import type { UnlistenFn } from "@tauri-apps/api/event";
import { listenWindowCommand, requestWindowCommand } from "./windowCommand";
import { invoke } from "@tauri-apps/api/core";
import type { NoteWindowState } from './notesStore';

const REQUEST_EVENT = "window-visibility-request";
const ACK_EVENT = "window-visibility-complete";
type VisibilityRequest = { visible: boolean; layout?: NoteWindowState };

/** Includes overflowed tabs so they can take a slot when another note leaves. */
export async function shownDesktopNotes() {
  return new Set(await invoke<string[]>('shown_desktop_notes'));
}
export function setDesktopVisibility(shown: boolean) {
  return invoke<void>('set_desktop_visibility', { shown });
}

export function requestWindowVisibility(label: string, visible: boolean, layout?: NoteWindowState): Promise<void> {
  return requestWindowCommand<VisibilityRequest>(label, REQUEST_EVENT, ACK_EVENT, { visible, layout },
    { fallbackError: "窗口显示状态切换失败" });
}

export function listenWindowVisibility(handler: (visible: boolean, expiresAt: number, layout?: NoteWindowState) => Promise<void>): Promise<UnlistenFn> {
  return listenWindowCommand<VisibilityRequest>(REQUEST_EVENT, ACK_EVENT, (payload, expiresAt) =>
    handler(payload.visible, expiresAt, payload.layout));
}
