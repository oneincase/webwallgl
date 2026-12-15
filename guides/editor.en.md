# Scene editor and Studio

[Home](../README.en.md) · [简体中文](editor.md) · [Plugins](plugins.md#english)

Open **?** in the title bar for the built-in guides. Use the Library to open a wallpaper, the layer tree to select and organize objects, and the inspector to edit the selection.

## Desktop and local server

[Releases](https://github.com/oneincase/webwallgl/releases) include macOS DMG, Windows installer and portable builds, and Linux AppImage and DEB packages. Check the source and version before opening an unsigned build.

- Run `npx webwallgl-app` for the desktop window. Use `--web` for the local server or `--port` to choose a port.
- Run `npx webwallgl-app --help` for all options.
- From source, run `pnpm build:app` to assemble `app/`, then `pnpm start:app` to launch it. Use `pnpm dist:desktop` to write installers to `release/`.

## Projects and storage

Start with a blank project or an image. New projects autosave in browser storage. Choose **Save to local folder** for unpacked files. Save a library wallpaper to a separate project directory to enable autosave without modifying the source. You can also open a folder, unpack a `scene.pkg`, or recover an interrupted draft from the startup banner.

Browser projects, snapshots and saved components belong to the current site and browser profile. A different port or profile may show a different library. Export a backup before clearing site data.

## Canvas and animation

| Task | Controls |
| --- | --- |
| Navigate | Zoom at the pointer with the wheel. Pan with the middle button or Space and drag. Click the zoom percentage to reset |
| Select and transform | Alt-click to cycle through overlapping layers. Alt-drag to copy the primary layer. Nudge with the arrows, hold Shift for larger steps, or choose a pivot for group transforms |
| Edit fields | Double-click plain text. Alt-drag numeric fields or press `=` to enter an expression such as `(1920-80)/2`. Right-click a label to copy, reset, bind or reuse animation for the same field |
| Keyframe | Click a diamond to key the current frame. Auto-key skips fields driven by bindings or scripts |
| Edit tracks | Drag a marquee across lanes and Shift-click to extend it. Move keys with the mouse or arrows, scale time, change interpolation or paste into the source tracks |
| Shape motion | Click a track name, select a channel and drag the Bézier handles. Loop regions and motion paths are preview aids |

A move is canceled if it would overwrite an unselected key, exceed track duration or affect a locked layer.

## Scene tools

- **Layers** include images, text, clocks, dates, video, audio, particles, models, containers, post-processing, lights and cameras. Drop media into the viewport or drag tree nodes to change parents.
- **Models** support glTF, GLB, FBX, OBJ, DAE, STL, PLY and 3DS import. Edit bone poses, clips and frame events. Turn an image into a mesh, deform it with pins, then record a `.mdl` clip or bake the result.
- **Effects and logic** include color adjustment, vignette, blur, waves, scrolling, pulse, multipass shaders and library effects. Bind user settings to layer fields or attach SceneScript templates.
- **Preview** includes stepping, playback speed, aspect ratio, fit, DPR and live FPS. Guides affect the viewport only. Camera, parallax, lighting, bloom and HDR settings belong to the scene. System audio and now-playing information require host support.
- **Navigation** includes a keyboard-accessible layer tree and a command palette with plugin shortcuts. Use ⌘K on macOS.

## Studio

| Tab | What to try |
| --- | --- |
| Assets | Filter files, drop images, find duplicates by SHA-256, locate layer references and relink supported paths. Static checks can miss dynamic lookups |
| History | Create a manual snapshot or restore a separate copy. Folder autosaves can record a version every five minutes per project. Automatic versions skip snapshots over 64 MiB and retain up to 10 snapshots totaling 256 MiB across projects. Manual versions are excluded from rotation |
| Effects | Paint up to 48 samples on tint, wave, pulse or blur. Applying the mask generates a separate shader. Adjust box emitters, velocity, color and fades where supported. The preview is approximate and editing a shared particle file affects every reference |
| Design and Components | Reorder and group properties, set visibility conditions, bind several layers or test the end-user view. Save a selection with its children and animations. Referenced assets must exist in the destination project |
| Animate | Combine motion and particles in one undoable edit. Suggestions use an available on-device model or a labeled keyword fallback. Review the proposed actions before applying |
| Debug and Publish | Edit scripts, locate errors and watch live layer values. Layer load estimates use pass and script counts. Run a package preflight without downloading the output |

## Export

Use `scene.pkg` for a packed scene with converted textures, an unpacked ZIP for collaboration, a Workshop directory for upload, MP4 for rendered video or PNG for the current frame. Preflight reads the package back. Test the result in your target environment to check visual compatibility.

Run `pnpm verify:editor:motion` and `pnpm verify:editor:studio` with a WebGL-capable Chromium browser. Set `WE_CHROME` to the executable path if needed.
