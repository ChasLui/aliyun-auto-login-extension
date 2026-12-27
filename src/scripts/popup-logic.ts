import type { StorageAreaLike } from "./utils/storage";

export interface PopupDependencies {
  documentRef: Document;
  storageArea: StorageAreaLike | undefined;
  closeWindow: () => void;
}

function setStatus(
  statusElement: HTMLElement | null,
  message: string,
  state: "info" | "error" = "info",
): void {
  if (!statusElement) {
    return;
  }
  statusElement.textContent = message;
  if (typeof statusElement.setAttribute === "function") {
    statusElement.setAttribute("data-state", state);
  }
}

export async function initializePopup(
  dependencies: PopupDependencies,
): Promise<void> {
  const { documentRef, storageArea, closeWindow } = dependencies;
  const accountForm = documentRef.getElementById("account-form");
  const usernameInput = documentRef.getElementById(
    "username",
  ) as HTMLInputElement | null;
  const passwordInput = documentRef.getElementById(
    "password",
  ) as HTMLInputElement | null;
  const saveButton = documentRef.getElementById(
    "save",
  ) as HTMLButtonElement | null;
  const clearButton = documentRef.getElementById(
    "clear",
  ) as HTMLButtonElement | null;
  const statusElement = documentRef.getElementById("status");

  let isSaving = false;

  const persistAccount = async () => {
    if (isSaving || !storageArea) {
      return;
    }
    isSaving = true;
    if (saveButton) {
      saveButton.disabled = true;
    }
    try {
      const account = {
        username: (usernameInput?.value ?? "").trim(),
        password: passwordInput?.value ?? "",
      };
      await storageArea.set({ account });
      closeWindow();
    } catch {
      setStatus(statusElement, "保存失败，请重试", "error");
    } finally {
      isSaving = false;
      if (saveButton) {
        saveButton.disabled = false;
      }
    }
  };

  if (accountForm) {
    accountForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void persistAccount();
    });
  } else if (saveButton) {
    saveButton.addEventListener("click", (event) => {
      event.preventDefault();
      void persistAccount();
    });
  }

  if (clearButton) {
    clearButton.addEventListener("click", () => {
      if (isSaving) {
        return;
      }
      isSaving = true;
      void (async () => {
        try {
          if (usernameInput) {
            usernameInput.value = "";
          }
          if (passwordInput) {
            passwordInput.value = "";
          }
          if (storageArea) {
            if (typeof storageArea.remove === "function") {
              await storageArea.remove("account");
            } else {
              await storageArea.set({
                account: { username: "", password: "" },
              });
            }
          }
          setStatus(statusElement, "已清空");
        } catch {
          setStatus(statusElement, "清空失败，请重试", "error");
        } finally {
          isSaving = false;
        }
      })();
    });
  }

  if (storageArea) {
    try {
      const storageResponse = await storageArea.get("account");
      const account = storageResponse?.account;
      if (account) {
        if (
          usernameInput &&
          usernameInput.value.length === 0 &&
          typeof account.username === "string"
        ) {
          usernameInput.value = account.username;
        }
        if (
          passwordInput &&
          passwordInput.value.length === 0 &&
          typeof account.password === "string"
        ) {
          passwordInput.value = account.password;
        }
      }
    } catch {
      setStatus(statusElement, "读取已保存账号失败", "error");
    }
  }
}
