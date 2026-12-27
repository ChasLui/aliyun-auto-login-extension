import { initializePopup } from "./popup-logic";
import storageArea from "./utils/storage";

void initializePopup({
  documentRef: document,
  storageArea,
  closeWindow: () => {
    window.close();
  },
});
