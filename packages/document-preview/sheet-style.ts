export const css = `
.ck-sheet-root{display:flex;flex-direction:column;width:100%;height:100%;min-height:0;color:var(--dp-fg);background:var(--dp-bg);font:13px/1.35 system-ui,sans-serif;overflow:hidden}
.ck-sheet-tools{display:flex;gap:6px;align-items:center;padding:6px 8px;flex-wrap:wrap;border-bottom:1px solid var(--dp-line)}
.ck-sheet-tools :is(select,input,button){font:inherit;background:var(--dp-bg);color:inherit;padding:3px 6px;border:1px solid var(--dp-line);border-radius:5px;height:28px;box-sizing:border-box}
.ck-sheet-tools select{max-width:155px}
.ck-sheet-tools input{width:120px;min-width:60px;user-select:text}
.ck-sheet-tools button{cursor:pointer;min-width:28px}
.ck-sheet-tools button:disabled{opacity:.5;cursor:default}
.ck-sheet-tools button:is(:hover,[aria-pressed=true]){color:var(--dp-accent);border-color:currentColor}
.ck-sheet-tools output,.ck-sheet-addr{color:var(--dp-muted);font-variant-numeric:tabular-nums}
.ck-sheet-notice{color:var(--dp-accent)}
.ck-sheet-detail{display:flex;gap:10px;align-items:center;border-bottom:1px solid var(--dp-line);padding:4px 8px;min-height:20px}
.ck-sheet-content{white-space:pre;overflow:auto;user-select:text;flex:1;max-height:3.5em}
.ck-sheet-grid{flex:1;overflow:auto;position:relative;min-height:0;overscroll-behavior:contain;user-select:none;outline:none;isolation:isolate}
.ck-sheet-body{position:relative;cursor:cell}
.ck-sheet-cell,.ck-sheet-label,.ck-sheet-box{box-sizing:border-box;position:absolute;overflow:hidden;white-space:pre;padding:1px 5px;border:0 solid var(--dp-line);border-width:0 1px 1px 0;display:flex;flex-direction:column;justify-content:safe center}
.ck-sheet-label{background:var(--dp-bg);color:var(--dp-muted);text-align:center;font-size:12px;z-index:2;cursor:default}
.ck-sheet-box{z-index:1;pointer-events:none;border:2px solid var(--dp-accent);background:color-mix(in srgb,var(--dp-accent) 12%,transparent)}
`;
