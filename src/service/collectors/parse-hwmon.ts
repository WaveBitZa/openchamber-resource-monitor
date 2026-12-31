// Pure: Linux `/sys/class/hwmon`, readable by everybody.

export type HwmonSensor = { chip: string; label: string | null; value: string | null };

/** Drivers of processor sensors, and the label of the whole processor where there are several. */
const CPU_CHIPS = ['k10temp', 'zenpower', 'coretemp', 'cpu_thermal', 'soc_thermal'];
const WHOLE = /^(Tctl|Tdie|Package id 0)$/;

const degrees = (text: string | null): number | null => {
  const value = Number(text?.trim() || NaN) / 1000;
  return value > 0 && value < 150 ? value : null;
};

/** The whole processor's temperature when the chip names it, otherwise its hottest sensor. */
export const cpuTemperature = (sensors: HwmonSensor[]): number | null => {
  const own = sensors.filter((sensor) => CPU_CHIPS.includes(sensor.chip.trim()));
  const whole = own.find((sensor) => WHOLE.test(sensor.label?.trim() ?? ''));
  const readings = (whole ? [whole] : own).map((sensor) => degrees(sensor.value)).filter((value) => value !== null);
  return readings.length > 0 ? Math.max(...readings) : null;
};

/** `temp1_input` in thousandths of a degree. */
export const milliDegrees = degrees;

/** `power1_average` in millionths of a watt. */
export const microWatts = (text: string | null): number | null => {
  const value = Number(text?.trim() || NaN) / 1_000_000;
  return value > 0 && value < 2_000 ? value : null;
};
