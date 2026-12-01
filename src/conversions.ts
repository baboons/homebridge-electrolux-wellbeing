import type { ApiReported, ApplianceState } from './types.js';

// Pure A9 fans support speeds from [1, 9].
const MAX_FAN_SPEED = 9;

export function toApplianceState(reported: ApiReported): ApplianceState {
  return {
    firmwareVersion: reported.FrmVer_NIU,
    workMode: reported.Workmode,
    filterLife: toNumber(reported.FilterLife),
    fanSpeed: toNumber(reported.Fanspeed),
    safetyLock: reported.SafetyLock,
    ionizer: reported.Ionizer,
    pm25: toNumber(reported.PM2_5),
    pm10: toNumber(reported.PM10),
    tvoc: toNumber(reported.TVOC),
    co2: toNumber(reported.CO2),
    temp: toNumber(reported.Temp),
    humidity: toNumber(reported.Humidity),
    envLightLevel: toNumber(reported.EnvLightLvl),
  };
}

function toNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

// HomeKit only deals with whole percentages, rounding both ways makes sure that
// every fan speed survives being converted back and forth.
export function fanSpeedToRotationSpeed(fanSpeed: number): number {
  return clamp(Math.round((fanSpeed / MAX_FAN_SPEED) * 100), 0, 100);
}

export function rotationSpeedToFanSpeed(rotationSpeed: number): number {
  const fanSpeed = Math.round((rotationSpeed / 100) * MAX_FAN_SPEED);
  return clamp(fanSpeed, 1, MAX_FAN_SPEED);
}

// Best effort attempt to convert Wellbeing TVOC ppb reading to μg/m3, but we lack insight into their algorithms
// or TVOC densities. We assume 1 ppb = 3.243 μg/m3 (see benzene @ 20C [1]) as this produces results (μg/m3) that fit
// quite well within the defined ranges in [2].
//
// Wellbeing defines 1500 ppb as possibly having an effect on health when exposed to these levels for a month, [2]
// lists 400-500 μg/m3 as _marginal_ which sounds like a close approximation. Here's an example where 1500 ppb falls
// within the _marginal_ range.
//
//   1500 * 3.243 / 10 = 486.45
//
// Note: It's uncertain why we have to divide the result by 10 for the values to make sense, perhaps this is a
// Wellbeing quirk, but at least the values look good.
//
// The maximum value shown by Wellbeing is 4000 ppb and the maximum value accepted by HomeKit is 1000 μg/m3, our
// assumed molecular density may put the value outside of the HomeKit range, but not by much, which seems acceptable:
//
//  4000 * 3.243 / 10 = 1297.2
//
// [1] https://uk-air.defra.gov.uk/assets/documents/reports/cat06/0502160851_Conversion_Factors_Between_ppb_and.pdf
// [2] https://myhealthyhome.info/assets/pdfs/TB531rev2TVOCInterpretation.pdf
export function convertTVOCToDensity(tvocppb: number): number {
  return clamp((tvocppb * 3.243) / 10, 0, 1000);
}
