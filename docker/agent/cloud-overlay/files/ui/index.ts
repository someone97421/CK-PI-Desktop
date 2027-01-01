import { createElement, type ReactNode } from "react";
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

export function showFileDialog<T>(cancel: T, render: (dialog: HTMLDialogElement, finish: (value: T) => void) => ReactNode): Promise<T> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "cloud-files";
    document.body.append(dialog);
    const root = createRoot(dialog);
    let result = cancel;
    dialog.addEventListener("close", () => {
      root.unmount();
      dialog.remove();
      resolve(result);
    }, { once: true });
    root.render(render(dialog, (value) => {
      result = value;
      dialog.close();
    }));
  });
}

function show(options: CloudFileOptions, manage: boolean): Promise<string[]> {
  return showFileDialog<string[]>([], (dialog, finish) => createElement(CloudPanel, { dialog, options, manage, finish }));
}

export function openCloudFiles(path?: string): void {
  void show({ path }, true);
}

export function pickCloudFiles(options: CloudFileOptions): Promise<string[]> {
  return show(options, false);
}
