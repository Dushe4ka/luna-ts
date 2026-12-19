import { parseOffice } from "./parse.ts";

self.onmessage = async (event: MessageEvent<{ blob: Blob; name: string }>) => {
  self.postMessage(await parseOffice(event.data));
};
