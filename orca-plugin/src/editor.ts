// DASH-1 probe editor: shows a data URL image and what the worker answers through plugin.request.
// A 2x2 red PNG: if it shows, data URL images work in the editor frame.
const DOT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8Dwn4GBgYGBAQAh9AP9oXlZ1QAAAABJRU5ErkJggg=='

document.body.style.cssText = 'margin:0;padding:12px;font:12px ui-monospace,monospace;color:var(--orca-foreground);background:var(--orca-background)'
const img = document.createElement('img')
img.src = DOT
img.width = 64
img.height = 64
img.style.imageRendering = 'pixelated'
img.alt = 'data URL probe'
const imgState = document.createElement('div')
img.onload = () => { imgState.textContent = `data URL image: loaded (${img.naturalWidth}x${img.naturalHeight})` }
img.onerror = () => { imgState.textContent = 'data URL image: FAILED' }
const refresh = document.createElement('button')
refresh.textContent = 'Refresh'
const out = document.createElement('pre')
out.style.whiteSpace = 'pre-wrap'
document.body.append(img, imgState, refresh, out)

async function load() {
  out.textContent = 'asking the worker…'
  try {
    const r = await (window as any).orca.plugin.request('probe', {})
    out.textContent = 'plugin.request: OK\n' + JSON.stringify(r, null, 2)
  } catch (e) {
    out.textContent = 'plugin.request: FAILED ' + String((e as Error)?.message ?? e)
  }
}
refresh.addEventListener('click', load)
load()
