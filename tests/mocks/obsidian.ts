import type { TAbstractFile, Vault } from "obsidian";

export const Platform = {
  isDesktop: false,
  isMobile: true,
};

export class TFolder {
  path: string;
  name: string;
  vault: Vault;
  parent: TFolder | null = null;
  children: TAbstractFile[] = [];

  constructor(path: string, children: TAbstractFile[] = []) {
    this.path = path;
    this.name = path.split("/").pop() ?? path;
    this.vault = {} as Vault;
    this.children = children;
  }

  isRoot(): boolean {
    return this.path === "" || this.path === "/";
  }
}

export class TFile {
  path: string;
  name: string;
  basename: string;
  extension: string;
  vault: Vault;
  parent: TFolder | null = null;
  stat: { size: number; mtime: number; ctime: number };

  constructor(path: string, size = 100, mtime = 1000) {
    this.path = path;
    this.name = path.split("/").pop() ?? path;
    const dot = this.name.lastIndexOf(".");
    this.basename = dot > 0 ? this.name.slice(0, dot) : this.name;
    this.extension = dot > 0 ? this.name.slice(dot + 1) : "";
    this.vault = {} as Vault;
    this.stat = { size, mtime, ctime: mtime };
  }
}

export class Notice {
  message: string;
  constructor(message: string, _timeout?: number) {
    this.message = message;
  }
  setMessage(message: string): this {
    this.message = message;
    return this;
  }
  hide(): void {}
}

export class Modal {}
export class PluginSettingTab {}
export class Setting {}
export class ExtraButtonComponent {}
export class SecretComponent {
  setValue(): this {
    return this;
  }
  onChange(): this {
    return this;
  }
}

export function setIcon(): void {}

export function getLanguage(): string {
  return "en";
}

export async function requestUrl(): Promise<never> {
  throw new Error("requestUrl mock should be overridden via requestFn");
}
