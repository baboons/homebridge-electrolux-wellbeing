import type { AxiosInstance } from 'axios';
import type {
  API,
  Characteristic,
  CharacteristicValue,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
  WithUUID,
} from 'homebridge';

import { createClient, formatError } from './api.js';
import {
  clamp,
  convertTVOCToDensity,
  fanSpeedToRotationSpeed,
  rotationSpeedToFanSpeed,
  toApplianceState,
} from './conversions.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import {
  WorkModes,
  type AccessoryContext,
  type ApiAppliance,
  type ApiApplianceData,
  type ApplianceState,
  type WellbeingConfig,
} from './types.js';

const DEFAULT_POLL_TIME_S = 10;
const MIN_POLL_TIME_S = 5;

const MIN_RETRY_DELAY_S = 60;
const MAX_RETRY_DELAY_S = 30 * 60;

// HomeKit writes all characteristics of a scene at once, but in no particular
// order. Wait for all of them so that we can send the commands in an order that
// makes sense to the appliance.
const COMMAND_BATCH_MS = 50;

const FILTER_CHANGE_THRESHOLD = 10;

type Accessory = PlatformAccessory<AccessoryContext>;
type ServiceType = typeof Service.AirPurifier;
type CharacteristicType = WithUUID<new () => Characteristic>;
type Command = [name: string, value: CharacteristicValue];

/** Changes requested by HomeKit that are yet to be sent to the appliance. */
interface Changes {
  active?: boolean;
  targetWorkMode?: WorkModes;
  rotationSpeed?: number;
  safetyLock?: CharacteristicValue;
  ionizer?: CharacteristicValue;
}

export class ElectroluxWellbeingPlatform implements DynamicPlatformPlugin {
  private readonly Service: typeof Service;
  private readonly Characteristic: typeof Characteristic;
  private readonly config: WellbeingConfig;
  private readonly accessories = new Map<string, Accessory>();
  private readonly batches = new Map<
    string,
    { changes: Changes; done: Promise<void> }
  >();
  private readonly commandQueues = new Map<string, Promise<void>>();

  private client?: AxiosInstance;
  private timer?: NodeJS.Timeout;
  private connectAttempts = 0;
  private isShutdown = false;

  constructor(
    private readonly log: Logging,
    config: PlatformConfig,
    private readonly api: API,
  ) {
    this.config = config;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    api.on('didFinishLaunching', () => void this.connect());
    api.on('shutdown', () => {
      this.isShutdown = true;
      clearTimeout(this.timer);
    });
  }

  /** Invoked by Homebridge for every accessory restored from its cache. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Configuring accessory %s', accessory.displayName);
    this.setupAccessory(accessory as Accessory);
  }

  private async connect(): Promise<void> {
    const { username, password } = this.config;

    if (!username || !password) {
      this.log.warn('Please configure this plugin first.');
      return;
    }

    try {
      this.client ??= await createClient({ username, password });
      await this.discoverAppliances();
    } catch (err) {
      const delay = Math.min(
        MIN_RETRY_DELAY_S * 2 ** this.connectAttempts++,
        MAX_RETRY_DELAY_S,
      );
      this.log.error(
        'Could not connect to Electrolux Wellbeing, retrying in %ss: %s',
        delay,
        formatError(err),
      );
      this.schedule(() => this.connect(), delay);
      return;
    }

    await this.poll(this.getPollTime());
  }

  private async poll(pollTime: number): Promise<void> {
    await Promise.all(
      [...this.accessories.values()].map((accessory) =>
        this.refreshAccessory(accessory),
      ),
    );

    // Schedule the next poll only once this one is done, so that they can't
    // pile up when the API is slow to respond.
    this.schedule(() => this.poll(pollTime), pollTime);
  }

  private schedule(callback: () => Promise<void>, delaySeconds: number): void {
    if (!this.isShutdown) {
      this.timer = setTimeout(() => void callback(), delaySeconds * 1000);
    }
  }

  private getPollTime(): number {
    const pollTime = Number(this.config.pollTime ?? DEFAULT_POLL_TIME_S);

    if (!(pollTime >= MIN_POLL_TIME_S)) {
      this.log.info(
        'Set poll time is below %ss, forcing %ss',
        MIN_POLL_TIME_S,
        MIN_POLL_TIME_S,
      );
      return MIN_POLL_TIME_S;
    }

    this.log.debug('Refreshing every %ss', pollTime);
    return pollTime;
  }

  private async discoverAppliances(): Promise<void> {
    const { data: appliances } = await this.getClient().get<ApiAppliance[]>(
      '/Domains/Appliances',
    );

    for (const appliance of appliances) {
      this.addAccessory(appliance);
    }
  }

  private addAccessory({ applianceName, modelName, pncId }: ApiAppliance) {
    const uuid = this.api.hap.uuid.generate(pncId);

    if (this.accessories.has(uuid)) {
      this.log.info(
        'Accessory name %s already added, loading from cache',
        applianceName,
      );
      return;
    }

    this.log.info('Adding new accessory with name %s', applianceName);
    const accessory = new this.api.platformAccessory<AccessoryContext>(
      applianceName,
      uuid,
    );
    accessory.context.pncId = pncId;

    accessory
      .getService(this.Service.AccessoryInformation)!
      .setCharacteristic(this.Characteristic.Manufacturer, 'Electrolux')
      .setCharacteristic(this.Characteristic.Model, modelName)
      .setCharacteristic(this.Characteristic.SerialNumber, pncId);

    this.setupAccessory(accessory);

    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
      accessory,
    ]);
  }

  private setupAccessory(accessory: Accessory): void {
    const { Service, Characteristic } = this;

    accessory.on('identify', () => {
      this.log.info('%s identified!', accessory.displayName);
    });

    const purifier = this.getOrAddService(accessory, Service.AirPurifier);

    // The filter used to be part of the air purifier service, which HomeKit
    // doesn't support.
    for (const type of [
      Characteristic.FilterLifeLevel,
      Characteristic.FilterChangeIndication,
    ]) {
      if (purifier.testCharacteristic(type)) {
        purifier.removeCharacteristic(purifier.getCharacteristic(type));
      }
    }
    purifier.addLinkedService(
      this.getOrAddService(accessory, Service.FilterMaintenance),
    );

    const isChanged = (type: CharacteristicType, value: CharacteristicValue) =>
      purifier.getCharacteristic(type).value !== value;

    purifier
      .getCharacteristic(Characteristic.Active)
      .onSet(async (value: CharacteristicValue) => {
        if (isChanged(Characteristic.Active, value)) {
          await this.applyChanges(accessory, {
            active: value === Characteristic.Active.ACTIVE,
          });
        }
      });

    purifier
      .getCharacteristic(Characteristic.TargetAirPurifierState)
      .onSet((value: CharacteristicValue) =>
        this.applyChanges(accessory, {
          targetWorkMode:
            value === Characteristic.TargetAirPurifierState.MANUAL
              ? WorkModes.Manual
              : WorkModes.Auto,
        }),
      );

    purifier
      .getCharacteristic(Characteristic.RotationSpeed)
      .onSet((value: CharacteristicValue) =>
        this.applyChanges(accessory, { rotationSpeed: Number(value) }),
      );

    purifier
      .getCharacteristic(Characteristic.LockPhysicalControls)
      .onSet(async (value: CharacteristicValue) => {
        if (isChanged(Characteristic.LockPhysicalControls, value)) {
          await this.applyChanges(accessory, { safetyLock: value });
        }
      });

    purifier
      .getCharacteristic(Characteristic.SwingMode)
      .onSet(async (value: CharacteristicValue) => {
        if (isChanged(Characteristic.SwingMode, value)) {
          await this.applyChanges(accessory, { ionizer: value });
        }
      });

    this.accessories.set(accessory.UUID, accessory);
  }

  private applyChanges(accessory: Accessory, changes: Changes): Promise<void> {
    const { pncId } = accessory.context;
    const pending = this.batches.get(pncId);

    if (pending) {
      Object.assign(pending.changes, changes);
      return pending.done;
    }

    const done = new Promise((resolve) =>
      setTimeout(resolve, COMMAND_BATCH_MS),
    ).then(() => {
      this.batches.delete(pncId);
      return this.enqueueCommands(accessory, toCommands(changes));
    });
    this.batches.set(pncId, { changes, done });

    return done;
  }

  /** Sends commands in order, once all earlier ones have been processed. */
  private enqueueCommands(
    accessory: Accessory,
    commands: Command[],
  ): Promise<void> {
    const { pncId } = accessory.context;
    const previous = this.commandQueues.get(pncId) ?? Promise.resolve();

    const result = previous.then(() => this.sendCommands(accessory, commands));
    this.commandQueues.set(
      pncId,
      result.catch(() => undefined),
    );

    return result;
  }

  private async sendCommands(
    accessory: Accessory,
    commands: Command[],
  ): Promise<void> {
    const { pncId } = accessory.context;

    try {
      for (const [name, value] of commands) {
        const response = await this.getClient().put<unknown>(
          `/Appliances/${pncId}/Commands`,
          { [name]: value },
        );
        this.log.debug('command responded', response.data);
        this.log.info(
          '%s %s was set to %s',
          accessory.displayName,
          name,
          value,
        );
      }
    } catch (err) {
      this.log.error(
        'Could not control %s: %s',
        accessory.displayName,
        formatError(err),
      );
      throw new this.api.hap.HapStatusError(
        this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  private async refreshAccessory(accessory: Accessory): Promise<void> {
    try {
      const { data } = await this.getClient().get<ApiApplianceData>(
        `/Appliances/${accessory.context.pncId}`,
      );
      const state = toApplianceState(data.twin.properties.reported);

      this.log.debug('Fetched %s:', accessory.displayName, state);
      this.updateAccessory(accessory, state);
    } catch (err) {
      this.log.warn(
        'Could not update %s: %s',
        accessory.displayName,
        formatError(err),
      );
    }
  }

  /**
   * Updates HomeKit with all known values. Sensors are added the first time they
   * report a reading since not all models have all of them.
   */
  private updateAccessory(accessory: Accessory, state: ApplianceState): void {
    const { Service, Characteristic } = this;
    const serviceCount = accessory.services.length;

    const update = (
      service: ServiceType,
      characteristic: CharacteristicType,
      value: CharacteristicValue | undefined,
    ) => {
      if (value !== undefined) {
        this.getOrAddService(accessory, service).updateCharacteristic(
          characteristic,
          value,
        );
      }
    };

    // Keep firmware revision up-to-date in case the device is updated.
    update(
      Service.AccessoryInformation,
      Characteristic.FirmwareRevision,
      state.firmwareVersion,
    );

    update(
      Service.TemperatureSensor,
      Characteristic.CurrentTemperature,
      state.temp,
    );
    update(
      Service.HumiditySensor,
      Characteristic.CurrentRelativeHumidity,
      map(state.humidity, (humidity) => clamp(humidity, 0, 100)),
    );
    update(
      Service.CarbonDioxideSensor,
      Characteristic.CarbonDioxideLevel,
      map(state.co2, (co2) => clamp(co2, 0, 100000)),
    );

    if (state.envLightLevel !== undefined) {
      // Env Light Level needs to be tested with lux meter
      update(
        Service.LightSensor,
        Characteristic.CurrentAmbientLightLevel,
        clamp(state.envLightLevel, 0.0001, 100000),
      );
    } else if (state.temp !== undefined) {
      // The light sensor used to be added for all models. Other readings being
      // available means that this one isn't just temporarily missing.
      const lightSensor = accessory.getService(Service.LightSensor);
      if (lightSensor) {
        accessory.removeService(lightSensor);
      }
    }

    update(
      Service.AirQualitySensor,
      Characteristic.AirQuality,
      map(state.pm25, (pm25) => this.getAirQualityLevel(pm25)),
    );
    update(
      Service.AirQualitySensor,
      Characteristic.PM2_5Density,
      map(state.pm25, (pm25) => clamp(pm25, 0, 1000)),
    );
    update(
      Service.AirQualitySensor,
      Characteristic.PM10Density,
      map(state.pm10, (pm10) => clamp(pm10, 0, 1000)),
    );
    update(
      Service.AirQualitySensor,
      Characteristic.VOCDensity,
      map(state.tvoc, convertTVOCToDensity),
    );

    update(
      Service.FilterMaintenance,
      Characteristic.FilterLifeLevel,
      map(state.filterLife, (filterLife) => clamp(filterLife, 0, 100)),
    );
    update(
      Service.FilterMaintenance,
      Characteristic.FilterChangeIndication,
      map(state.filterLife, (filterLife) =>
        filterLife < FILTER_CHANGE_THRESHOLD
          ? Characteristic.FilterChangeIndication.CHANGE_FILTER
          : Characteristic.FilterChangeIndication.FILTER_OK,
      ),
    );

    update(
      Service.AirPurifier,
      Characteristic.Active,
      map(state.workMode, (workMode) =>
        workMode === WorkModes.Off
          ? Characteristic.Active.INACTIVE
          : Characteristic.Active.ACTIVE,
      ),
    );
    update(
      Service.AirPurifier,
      Characteristic.CurrentAirPurifierState,
      map(state.workMode, (workMode) =>
        workMode === WorkModes.Off
          ? Characteristic.CurrentAirPurifierState.INACTIVE
          : Characteristic.CurrentAirPurifierState.PURIFYING_AIR,
      ),
    );
    update(
      Service.AirPurifier,
      Characteristic.TargetAirPurifierState,
      map(state.workMode, (workMode) =>
        workMode === WorkModes.Auto
          ? Characteristic.TargetAirPurifierState.AUTO
          : Characteristic.TargetAirPurifierState.MANUAL,
      ),
    );
    update(
      Service.AirPurifier,
      Characteristic.RotationSpeed,
      map(state.fanSpeed, fanSpeedToRotationSpeed),
    );
    update(
      Service.AirPurifier,
      Characteristic.LockPhysicalControls,
      map(state.safetyLock, Number),
    );
    update(
      Service.AirPurifier,
      Characteristic.SwingMode,
      map(state.ionizer, Number),
    );

    if (accessory.services.length !== serviceCount) {
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  private getOrAddService(accessory: Accessory, type: ServiceType): Service {
    return accessory.getService(type) ?? accessory.addService(type);
  }

  private getClient(): AxiosInstance {
    if (!this.client) {
      throw new Error('Not connected to Electrolux Wellbeing');
    }

    return this.client;
  }

  private getAirQualityLevel(pm25: number): number {
    const { AirQuality } = this.Characteristic;

    if (pm25 < 6) {
      return AirQuality.EXCELLENT;
    }
    if (pm25 < 12) {
      return AirQuality.GOOD;
    }
    if (pm25 < 36) {
      return AirQuality.FAIR;
    }
    if (pm25 < 50) {
      return AirQuality.INFERIOR;
    }

    return AirQuality.POOR;
  }
}

/**
 * Converts changes to commands. The work mode has to be set before the fan speed
 * since the appliance ignores the latter unless it's in manual mode.
 */
function toCommands(changes: Changes): Command[] {
  const { active, targetWorkMode, rotationSpeed, safetyLock, ionizer } =
    changes;
  const commands: Command[] = [];

  if (active === false) {
    commands.push(['WorkMode', WorkModes.Off]);
  } else {
    if (targetWorkMode !== undefined) {
      commands.push(['WorkMode', targetWorkMode]);
    } else if (active) {
      commands.push(['WorkMode', WorkModes.Auto]);
    }
    // Zero isn't a valid fan speed. HomeKit deactivates the air purifier when it
    // wants it to be turned off.
    if (rotationSpeed) {
      commands.push(['FanSpeed', rotationSpeedToFanSpeed(rotationSpeed)]);
    }
  }

  if (safetyLock !== undefined) {
    commands.push(['SafetyLock', safetyLock]);
  }
  if (ionizer !== undefined) {
    commands.push(['Ionizer', ionizer]);
  }

  return commands;
}

function map<T, U>(value: T | undefined, fn: (value: T) => U): U | undefined {
  return value === undefined ? undefined : fn(value);
}
