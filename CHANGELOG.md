# Changelog

## 2.3.2

- Memory is no longer shown twice: the tile's top line now says how much is used of the total, and the second memory bar inside the tile is gone.

## 2.3.1

- The update speed now also holds when OpenChamber is open in a second window or on another device. A window that was open before the change kept asking for the old speed and slowed the others down to it. All windows now follow the saved setting, without reloading.
- The lists of programs update at the chosen speed too, up to once a second. They used to skip every other update.
- No update is skipped or shown late any more.

## 2.3.0

- New setting: how often everything updates, from 50 ms to 10 seconds. It is in Settings → Extensions → Resource Monitor (OpenChamber 2.11.1 or newer).
- Yellow from 80 % and red from 90 %, for CPU, memory, GPU and disks alike, and at once. CPU and GPU used to wait a full minute and never turned red.
- All tiles can be open at the same time again. What does not fit in the 480 px OpenChamber gives a section scrolls with the mouse wheel, without a scrollbar.

## 2.2.3

- The tiles keep their full width when the pointer moves over them.

## 2.2.2

- The name comes first, with a symbol for the hardware, and all percentages line up on the right.
- The disks tile shows how full the fullest disk is, with its free space beside the name.

## 2.2.1

- No more scrollbar. OpenChamber gives a section at most 480 px, so when the open tiles no longer fit, the one opened longest ago closes.

## 2.2.0

- New look: four full-width tiles that open inside themselves. Several can be open, and OpenChamber remembers which.
- Every tile has a bar that shows how full or busy it is, yellow as a warning and red when it is almost full. Disks and GPU memory have the colours too.
- Everything is in the Work Status section now. The panel in the sidebar is gone, and its icon and badge with it.
- Charts fill the whole width from the first readings.
- The section works again in OpenChamber 2.0.1 to 2.7. The height that 2.1.0 asked for was more than those versions allow.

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
