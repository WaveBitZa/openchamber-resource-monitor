# Design

Written by Alexander Fuchs for System Monitor 1.0 and kept up to date for Resource Monitor.

## Goal

An OpenChamber extension for all users that shows the load of the machine OpenChamber runs on: one section in the Work Status panel, with tiles that open for the details. macOS, Linux and Windows. All OpenChamber languages. Fixed thresholds; the one setting is the pace.

## Approach

The service measures and computes; the frame only draws. One service per OpenChamber instance samples at the chosen pace (2 s by default) while the frame asks, keeps the points of the charts. The frame fetches a finished snapshot from `GET /stats`, so every open window shows the same and the history survives folding the section. Rejected: the frame computing deltas themselves (duplicate logic, diverging views); a native helper binary (cross-compilation, unsigned binaries, no clear gain).

## Contract

`src/shared/stats.ts`. Every source (`cpu`, `memory`, `gpus`, `disks`) is either `ok` with values or `unavailable` with a reason (`tool-missing`, `no-device`, `unsupported`, `failed`). Unknown values are `null`.

## Sampling

- First request primes the CPU baseline, waits 500 ms, measures, then ticks every 2 s.
- 30 s without a request: stop, end helper processes, drop the history.
- Programs, disk speeds and the CPU temperature (at the chosen pace; programs and temperatures at most once a second) are "details": measured beside the tick, and only while a frame asks with `?details=1`. They stop 6 s after the last frame closes.
- Disks every 30 s. A failing source keeps its last value for two failures and reports `unavailable` on the third; anything unavailable is retried after 60 s.

- The pace is a setting (50 ms to 10 s). The service reads it from OpenChamber, because it serves several windows and devices at once and one that was open already keeps asking for the old pace; where OpenChamber cannot tell, the fastest window counts. The answer says when the next reading is due, and the frame asks just after that. Below 1 s one nvidia-smi keeps printing (`-lms`) instead of one starting per reading, which costs about 90 ms each; it ends when its output has no reader. Loads and speeds compare with a reading at least 250 ms old, because Windows counts processor time in steps of about 16 ms.

## Sources

See the README table. Decisions worth knowing:

- macOS memory follows Activity Monitor (`vm_stat`: anonymous − purgeable + wired + compressed); `os.freemem()` would show a Mac as nearly full.
- APFS volumes share their container's space; volumes with equal size and free space are folded into one disk.
- Linux containers (`/.dockerenv`, `/run/.containerenv`, `/proc/1/cgroup`) use cgroup v2 (v1 fallback) limits. Without a limit, host values, still marked *Container*. Bind mounts with identical figures are one filesystem.
- Windows: one long-lived PowerShell helper reads raw performance counters through .NET's `ReadCategory()` when it is asked, and sleeps in between. The WMI classes over the same counters kept `WmiPrvSE` busy for seconds per reading. .NET takes the English counter names on every Windows language. The helper ends when its input closes, so with the service.
- MSI Afterburner publishes its readings in shared memory (`MAHMSharedMemory`). It is only read, only while Afterburner runs, and only used for a graphics card when there is no doubt which card is meant. Reading the CPU temperature without such a program needs a driver, which this extension will not install.

## Interface

Four full-width tiles, each with the number, a bar, a chart and its details inside. A rail panel existed until 2.1; it was removed because it repeated the section. Without it there is no rail icon and no badge.

## Colours

CPU, memory, GPU and disks: yellow at 80 %, red at 90 %, at once. The frame decides from the number it shows. Swap has no colour: macOS grows it as needed, so it is nearly always almost full.

## Out of scope

Other settings, network, fan speeds, battery, other sensor programs (HWiNFO, LibreHardwareMonitor), container detection on macOS/Windows hosts, VS Code and mobile (OpenChamber loads no extensions there).
