import { runContentScript, type SessionStoreLike } from "./content-logic";
import storageArea from "./utils/storage";

function readSessionStore(): SessionStoreLike | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

void runContentScript({
  documentRef: document,
  locationHref: location.href,
  topWindow: window.top,
  storageArea,
  sessionStore: readSessionStore(),
});
