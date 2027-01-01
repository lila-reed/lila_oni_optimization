# Lila ONI Optimization

**English** · [简体中文](README.zh-CN.md) · [한국어](README.ko.md) · [Русский](README.ru.md)

Lila ONI Optimization is a standalone performance mod for *Oxygen Not Included*. It helps keep the camera and controls responsive in large or late-game colonies, both while paused and when the simulation struggles to keep up.

**Game compatibility** — Mod version `0.1.1` supports **U60-766861 only**. On other builds the mod applies no patches. After a game update, use a compatible release. Editing `mod_info.yaml` alone won't enable the patches.

## What it does

| Feature | What it helps with | When it runs |
| --- | --- | --- |
| `idle` | Smoother camera movement while paused | On large maps, once the paused scene settles |
| `textures` | Fewer redundant texture uploads when viewing overlays | On any map |
| `pacing` | Smoother controls during long simulation waits | On large maps at 1×, 2× or 3× with the game in focus, after repeated stalls |

Both `idle` and `pacing` require **at least 524,288 cells** across the whole game grid. Both stay inactive in Sandbox mode.

The mod runs offline, requires no AI assistant and adds no components to your saves. You can use it alongside Cluster Generation Manager (CGM) and Lila ONI MCP.

## Install on Windows

Close the game, then choose one installation method. If you downloaded the repository as a ZIP from GitHub, follow the **From source** instructions.

### From a packaged ZIP

Extract `Lila.OniOptimization.zip` into the following folder under **Documents**. The DLL and both YAML files should sit directly inside `Lila.OniOptimization`, with no extra folder in between.

```text
Klei\OxygenNotIncluded\mods\Local\Lila.OniOptimization\
├── Lila.OniOptimization.dll
├── mod.yaml
└── mod_info.yaml
```

### From source

With the .NET SDK and the game installed, open PowerShell in the repository root and run [the build script](build.ps1).

```powershell
.\build.ps1 -Install
```

If the game is in a different Steam library, specify its installation folder with `-GameDir`.

```powershell
.\build.ps1 -Install -GameDir 'D:\SteamLibrary\steamapps\common\OxygenNotIncluded'
```

To build the ZIP without installing, run `.\build.ps1`. The package appears in `bin\Lila.OniOptimization.zip`.

### Enable and verify

1. Launch the game, open **Mods**, enable **Lila ONI Optimization** and restart when prompted.
2. Load a colony and play as usual. All three features are on by default and activate automatically when their conditions are met.
3. To check which patches loaded, search `%USERPROFILE%\AppData\LocalLow\Klei\Oxygen Not Included\Player.log` for `[Lila.OniOptimization]`. If another mod has already patched a required method, the affected feature is skipped and the others can still load.

### Language

Once the mod is enabled and the game restarts, its name and tooltip in **Mods** follow the game language. Open **Translations** in the main menu, choose English, Simplified Chinese, Korean or Russian, and restart when prompted. Before the mod loads, or for other languages, the entry uses English.

## Choose a speed

If the game stutters at 3×, try **1× while building or moving the camera**. If the simulation already keeps up at 3×, use whichever speed you prefer.

Higher FPS can come at a small cost in simulation speed. In a short test on one PC with a late-game save of about 1.35 million cells, switching from 3× to 1× with the mod enabled more than doubled the frame rate. The game clock slowed by about 3%.

| Selected speed | Mod | Average FPS | Game seconds per real second |
| --- | --- | ---: | ---: |
| 3× | Off | 3.83 | 0.767 |
| 3× | On | 8.31 | 0.748 |
| 1× | Off | 3.79 | 0.757 |
| 1× | On | 19.92 | 0.726 |

Results vary with hardware, colony and camera view. For unattended runs, try disabling `pacing` and compare how far the game clock advances over the same real-time interval.

## Adjust or disable the mod

Create a UTF-8 file named `disabled.txt` beside `Lila.OniOptimization.dll`. Put one feature name per line and restart the game. To disable only frame pacing, enter this single line.

```text
pacing
```

- If another mod controls Unity timing, disable `pacing` first.
- If overlays lag while paused or another mod writes directly to simulation memory, try `idle` and `textures` on separate lines.
- To restore defaults, delete `disabled.txt` and restart. To turn off the entire mod, uncheck it in **Mods** and restart.

## How it works

- **[Paused refreshes](src/idle_refresh.cs)** — While paused, the mod combines repeated updates that advance no game time. Navigation still updates every frame. Panning with the right or middle mouse button leaves the full refresh interval at about 0.2 seconds. A left-click, a simulation message or a world change triggers a full refresh sooner.
- **[Texture uploads](src/texture_upload.cs)** — The mod skips duplicate uploads of unchanged data to the same texture. Fresh simulation results trigger a new upload even when the game reuses the same memory address.
- **[Frame pacing](src/frame_pacing.cs)** — When the main thread repeatedly waits for simulation results, the mod temporarily limits how much game time Unity can count in one frame. This spreads work across more frames while preserving the selected speed and physics timestep. Pausing, switching away from the game or exiting restores the original limit.

The mod keeps all active worlds and all simulation steps that advance time. It leaves material, temperature, production, task priority and pathfinding rules unchanged. A different frame rate can still change the timing of animations, input and other mods that run once per frame.

[Development, offline checks and performance measurements (Chinese)](doc/optimization.md)
