# Changelog

## 2.1.0

- The Work Status section shows everything the rail panel does: the four tiles, and the details of the one you click. Click the open tile again to close its details. The section remembers what was open.

## 2.0.0

First release as Resource Monitor, continuing Alexander Fuchs' System Monitor 1.0.2.

- New panel: four tiles for CPU, memory, GPU and disks. Click one for its details.
- New: the programs using the most CPU and memory, with the processes of one program counted together.
- New: read and write speed of every disk (Windows and Linux).
- New: temperature and power of the graphics card, and the CPU temperature on Linux and, while MSI Afterburner runs, on Windows.
- Windows: NVIDIA cards show their name, total memory and load again. `nvidia-smi` failed because the service environment has no `ProgramFiles`.
- Windows: one helper answers when it is asked, instead of a loop over WMI. The graphics reading without NVIDIA went from about 15 % of a 16-core PC to under 0.1 %.
- Disks no longer warn or count on the badge.

## 1.0.2

- The system disk is called "System (/)" in the panel and in warnings instead of just "/".
- macOS: swap is read every 10 seconds instead of every 2, one process start less per tick.
- Internal: the badge is set from a dedicated hook instead of the render callback.

## 1.0.1

- Windows: disks and GPU now show up. PowerShell hung when started from OpenChamber, because the service environment has no `PSModulePath`.

## 1.0.0

First release.

- Rail panel with CPU (overall, per core, two-minute chart, load average), memory and swap, GPUs and disks.
- Compact System section in the Work Status panel.
- Warnings for full disks and memory and for sustained CPU or GPU load, counted on the rail icon badge.
- macOS, Linux and Windows. Linux containers show their CPU and memory limits.
- All 13 OpenChamber languages.
