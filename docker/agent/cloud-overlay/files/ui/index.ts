import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { CloudPanel } from "./panel";
import "./panel.css";

export interface CloudFileOptions {
  path?: string;
  directory?: boolean;
  multiple?: boolean;
  save?: boolean;
  name?: string;
  title?: string;
  extensions?: string[];
}

function show(options: CloudFileOptions, manage: boolean): Promise<string[]> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "cloud-files";
    document.body.append(dialog);
    const root = createRoot(dialog);
    let result: string[] = [];
    dialog.addEventListener("close", () => {
      root.unmount();
      dialog.remove();
      resolve(result);
    }, { once: true });
    root.render(createElement(CloudPanel, {
      dialog, options, manage,
      finish(paths: string[]) {
        result = paths;
        dialog.close();
      },
    }));
  });
}

export function openCloudFiles(path?: string): void {
  void show({ path }, true);
}

export function pickCloudFiles(options: CloudFileOptions): Promise<string[]> {
  return show(options, false);
}
