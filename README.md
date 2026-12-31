# Resource Monitor for OpenChamber

An [OpenChamber](https://github.com/openchamber/openchamber) extension that shows what keeps the machine running OpenChamber busy: every CPU thread, memory, GPU, disks, temperatures and the busiest programs.

It continues [System Monitor](https://github.com/fuchs-alexander/openchamber-system-monitor) by Alexander Fuchs, which is no longer maintained.

<p>
  <img src="docs/section.png" alt="The System section in the Work Status panel: four tiles, every CPU thread and the busiest programs" width="270">
  <img src="docs/panel.png" alt="The panel with four tiles for CPU, memory, GPU and disks, and every CPU thread and the busiest programs below them" width="300">
  <img src="docs/panel-disks.png" alt="The panel in the light theme with free space, read and write speed of every disk" width="300">
</p>

- **Work Status section**: four tiles with a two-minute chart. Click one for the details below it, click it again to close them:
  - **CPU**: the load of every thread, and the five busiest programs.
  - **Memory**: what is in use, swap, and the five programs using the most.
  - **GPU**: every card with its load, memory, temperature and power.
  - **Disks**: every disk with its free space, read and write speed.
- **Rail panel**: the same view with more room.
- **Badge**: the rail icon counts active warnings for CPU, memory and GPU.
- **Containers**: inside a Linux container it shows the container's CPU and memory limits, marked as *Container*.
- **Light**: about 0.1 % of a 16-core PC while it is on screen (plus `nvidia-smi`, where there is an NVIDIA card), and nothing while it is not.
- Follows the OpenChamber theme and language (all 13 OpenChamber locales).

## Install

You need OpenChamber 2.0.1 or newer, on desktop or web. VS Code and mobile do not load extensions.

1. Open **Settings → Extensions**.
2. Paste `https://github.com/WaveBitZa/openchamber-resource-monitor` and click **add**.
3. Allow the local service when asked (see below for why).

It has its own id, so it can stand beside the old System Monitor. Remove that one when you no longer need it.

OpenChamber offers an **Update** button when a newer version is published here. To pin a version, add it to the URL: `…/openchamber-resource-monitor#v2.0.0`.

## What it measures, and where

Everything is measured on the machine where the OpenChamber **server** runs. If you are connected to a remote server, you see that server's load.

| | macOS | Linux | Windows |
|---|---|---|---|
| CPU | `os.cpus()` | `os.cpus()`, cgroup limit in a container | `os.cpus()` |
| CPU temperature | – | `/sys/class/hwmon` | MSI Afterburner, while it runs |
| Load average | `os.loadavg()` | `os.loadavg()` | – (Windows has none) |
| Memory | `vm_stat` (like Activity Monitor), `sysctl vm.swapusage` | `/proc/meminfo`, cgroup limit in a container | `os.totalmem()` / `os.freemem()` |
| GPU | `ioreg` (Apple Silicon and Intel) | `nvidia-smi`, AMD via `/sys/class/drm` | `nvidia-smi`, otherwise the GPU performance counters |
| GPU temperature and power | – | `nvidia-smi`, AMD via `hwmon` | `nvidia-smi`, otherwise MSI Afterburner, while it runs |
| Disks | `df`, APFS volumes folded into their container | `df`, real filesystems only | fixed drives |
| Read and write speed | – | `/proc/diskstats` | performance counters |
| Programs | `ps` | `/proc/<pid>/stat` | performance counters |

A value the system does not provide is left out or shown as *not available*, never as 0.

### Temperatures on Windows

Windows does not share the CPU temperature with normal programs. If [MSI Afterburner](https://www.msi.com/Landing/afterburner/graphics-cards) is running, this extension reads the values Afterburner already measures: the CPU temperature, and the temperature and power of a graphics card that is not from NVIDIA. NVIDIA cards need nothing extra. Without Afterburner everything else works the same. The extension installs no driver and never needs administrator rights.

## Warnings

| | Warning | Critical |
|---|---|---|
| Memory | 90 % used | 95 % used |
| CPU, GPU | 90 % or more for a full minute | – |

The badge on the rail icon shows how many warnings are active. OpenChamber clears it when you open the panel; it comes back when the set of warnings changes.

## Why it needs a local service

The panel runs in a sandboxed iframe that cannot read anything from the system. A small Node service in this package does the measuring. OpenChamber starts it with its own runtime, on `127.0.0.1` only, and passes the panel's requests through.

The service only reads, and sends nothing anywhere. It runs these commands, depending on the system: `df`, `ioreg`, `vm_stat`, `sysctl`, `ps`, `nvidia-smi`, `powershell`. It measures only while a panel or the status section asks (every 2 seconds) and goes idle 30 seconds after the last request.

## Known limits

- The badge updates while the Work Status panel is visible, because that section does the asking. With it closed, the badge keeps its last state.
- On Windows without an NVIDIA card, GPU memory shows as *in use* only. Windows does not report the total reliably.
- With several cards that are not from NVIDIA, Afterburner's temperatures are left out, because its order of cards differs from Windows'.
- On Linux and macOS a program's memory includes what it shares with others, so the numbers there run higher than on Windows.
- Container detection covers Linux containers (Docker, Podman, Kubernetes). Docker Desktop on macOS and Windows runs a Linux VM, so the extension inside it sees that VM.
- On Apple Silicon, GPU memory is shared with the CPU, so there is no separate total.

## Development

Needs [Bun](https://bun.sh) and Node 22+.

```bash
bun install
bun run check            # typecheck, tests, build
node scripts/smoke.mjs   # start the built service and check a real /stats answer
bun run preview          # both frames in a normal browser; add ?demo, ?light, ?locale=de or ?tile=disks to the address
```

Install your working copy with **Settings → Extensions → add** and the folder path. After `bun run build`, reload the OpenChamber window. A changed service picks up the new code after OpenChamber restarts it.

`dist/` is committed so that installing from the git URL works without a build step. See [AGENTS.md](AGENTS.md) for the layout and rules.

## License

[MIT](LICENSE). Copyright of the original work: Alexander Fuchs.
