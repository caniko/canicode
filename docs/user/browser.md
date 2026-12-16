# Built-in browser

T3 Code includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Local vs. remote**: Canicode Desktop (Tauri), web and mobile stream interactive tabs from the selected environment. `localhost` points to that environment, even when you're connected remotely. See [Browser host setup](./remote-access.md#browser-host-setup).
- **Find text**: Press `mod+f` inside a tab or choose **Find on page** from its menu. Electron can also load tabs locally over the [preview tunnel](./remote-access.md#browser-on-a-remote-environment).
- **Default browser (macOS)**: You can set the desktop app as your [default web browser](./default-browser.md).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles**: Maintain separate cookie/storage profiles and set a **Default browser profile**. Electron users can copy signed-in cookies from Chrome, Safari, Firefox, Zen, or Helium ([Import browser sessions](./browser-import.md)).
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Pick elements, annotate, and record

In Canicode Desktop and on the web, choose **Take control** before using the tools on an agent's streamed tab.

- **Annotate preview**: Click an element, drag a rectangle, or draw freehand. Add a comment and choose **Add to chat** to attach the selection and a cropped image, or **Send** to send them immediately.
- **Inspect**: Choose **Open DevTools** on a streamed tab to inspect elements and review recent console messages and network requests. This view is read-only.
- **Capture**: Click the camera for a screenshot or Shift-click to record. Click again to stop, then download the file or attach it to chat. A streamed recording stops when you leave the tab or release control. Set the frame rate and input indicators in **Settings → Browser**.

## Agent browser access

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using T3 Code's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts).
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Take control**: Click **Take control** before interacting with an agent's tab, and release control when you want the agent to resume.
