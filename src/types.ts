import type { PlatformConfig } from 'homebridge';

export interface WellbeingConfig extends PlatformConfig {
  username?: string;
  password?: string;
  pollTime?: number;
}

export interface AccessoryContext {
  pncId: string;
}

export enum WorkModes {
  Off = 'PowerOff',
  Manual = 'Manual',
  Auto = 'Auto',
}

/**
 * Normalized appliance state. Which values are available depends on the model
 * and on whether the appliance is online, so any reading may be missing.
 */
export interface ApplianceState {
  firmwareVersion?: string;
  workMode?: WorkModes;
  filterLife?: number;
  fanSpeed?: number;
  safetyLock?: boolean;
  ionizer?: boolean;
  pm25?: number;
  pm10?: number;
  tvoc?: number;
  co2?: number;
  temp?: number;
  humidity?: number;
  envLightLevel?: number;
}

/** Responses from the Wellbeing API, limited to the fields we make use of. */
export interface ApiAppliance {
  applianceName: string;
  modelName: string;
  pncId: string;
}

export interface ApiApplianceData {
  pncId: string;
  twin: {
    properties: {
      reported: ApiReported;
    };
  };
}

export interface ApiReported {
  FrmVer_NIU?: string;
  Workmode?: WorkModes;
  FilterLife?: number;
  Fanspeed?: number;
  SafetyLock?: boolean;
  Ionizer?: boolean;
  PM2_5?: number;
  PM10?: number;
  TVOC?: number;
  CO2?: number;
  Temp?: number;
  Humidity?: number;
  EnvLightLvl?: number;
}
