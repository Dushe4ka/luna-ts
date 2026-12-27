import type { ViewedSource } from "@luna/protocol";
import { useEffect, useRef, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { requestExtensionDraft } from "../state/extension-draft.ts";
import { useOrbChat } from "./useOrbChat.ts";

export function useOrbBridge(bridge: LunaBridge, options: Parameters<typeof useOrbChat>[0]) {
  const chat = useOrbChat(options);
  const [requested, setRequested] = useState<{ sessionId: string; citation: ViewedSource }>();
  useEffect(() => {
    if (!requested) return;
    const timer = setTimeout(() => setRequested(undefined), 10000);
    return () => clearTimeout(timer);
  }, [requested]);
  const [shortcut, setShortcut] = useState<{ text: string; project: string | null } | null>(null);
  const taskId = options.projects.openedTask?.id;
  const project = options.projects.selected;
  useEffect(() => {
    if (!shortcut) return;
    if (project !== (shortcut.project ?? "personal")) {
      if (project !== null) setShortcut(null);
      return;
    }
    if (!taskId) return;
    const focus = () => {
      const field = document.querySelector<HTMLTextAreaElement>(".composer__input");
      if (!field || field.disabled || field.readOnly) return false;
      if (shortcut.text.trim() && !requestExtensionDraft(taskId, shortcut.text)) return false;
      field.focus();
      setShortcut(null);
      return true;
    };
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect();
    });
    const frame = requestAnimationFrame(() => {
      if (!focus())
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["disabled", "readonly"],
        });
    });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [shortcut, taskId, project]);
  useEffect(() => {
    if (!shortcut) return;
    const expiry = setTimeout(() => setShortcut(null), 4000);
    return () => clearTimeout(expiry);
  }, [shortcut]);
  useEffect(() => {
    bridge.orbCommand?.({ type: "chatReady", ready: true });
    return () => bridge.orbCommand?.({ type: "chatReady", ready: false });
  }, [bridge]);
  const last = useRef(chat);
  last.current = chat;
  const { store, view } = chat.queue;
  useEffect(() => {
    bridge.orbCommand?.({ type: "queueState", view: store ? view : null });
  }, [bridge, store, view]);
  useEffect(() => {
    if (!bridge.orbCommand) return;
    const timer = setTimeout(
      () =>
        bridge.orbCommand?.({
          type: "report",
          status: chat.status,
          speakers: chat.speakers,
          answer: chat.answer.slice(-32000),
          viewedSources: chat.viewedSources,
          citations: chat.citations?.flatMap((citation) => {
            const shift = Math.max(0, chat.answer.length - 32000);
            return citation.start < shift
              ? []
              : [{ ...citation, start: citation.start - shift, end: citation.end - shift }];
          }),
        }),
      chat.status === "working" ? 40 : 0,
    );
    return () => clearTimeout(timer);
  }, [bridge, chat.answer, chat.citations, chat.viewedSources, chat.status, chat.speakers]);
  useEffect(
    () =>
      bridge.onOrb?.((event) => {
        const current = last.current;
        switch (event.type) {
          case "refreshProfile":
            void current.refreshProfile();
            break;
          case "profiles":
            void current
              .profiles(event.key)
              .then((result) =>
                bridge.orbCommand?.({ type: "profileResult", request: event.request, result }),
              );
            break;
          case "queueRefresh":
            void current.queue.store?.refresh();
            break;
          case "queueAction":
            if (current.queue.store?.sessionId === event.sessionId)
              void current.queue.store.act(event.action);
            break;
          case "send": {
            if (
              event.sessionId !== undefined &&
              event.sessionId !== current.queue.store?.sessionId
            ) {
              bridge.orbCommand?.({ type: "accepted", id: event.id, ok: false });
              break;
            }
            const files = event.attachments.map((f) => new File([f.bytes], f.name));
            void current
              .send(event.text, files, event.now, event.expectedMode)
              .then((ok) => bridge.orbCommand?.({ type: "accepted", id: event.id, ok }));
            break;
          }
          case "stop":
            void current.stop();
            break;
          case "new":
            void current.newTask();
            break;
          case "history":
            if (event.sourceId) {
              const citation =
                current.citations?.find((x) => x.sourceId === event.sourceId) ??
                current.viewedSources?.find((x) => x.sourceId === event.sourceId);
              if (!citation || !current.taskId) break;
              setRequested({ sessionId: current.taskId, citation });
            }
            current.openTask();
            break;
          case "window":
            if (current.status === "waiting") current.openTask();
            break;
          case "pasteMain": {
            const { projects, client } = options;
            if (!client) break;
            setShortcut({ text: event.text, project: projects.selected });
            if (!projects.openedTask) {
              if (projects.selectedItem) void projects.newTask();
              else
                void client
                  .createPersonalSession()
                  .then((task) => projects.openPersonal(task))
                  .catch(() => setShortcut(null));
            }
            break;
          }
        }
      }),
    [bridge, options],
  );
  return requested && requested.sessionId === taskId
    ? { citation: requested.citation, consume: () => setRequested(undefined) }
    : undefined;
}
