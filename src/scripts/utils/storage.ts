import extensionApi from "./ext";

export interface AccountCredentials {
  username: string;
  password: string;
}

export interface AccountStorageData {
  account?: AccountCredentials;
}

export interface StorageAreaLike {
  get(keys: string): Promise<AccountStorageData>;
  set(items: AccountStorageData): Promise<void>;
  remove?(keys: string): Promise<void>;
}

interface StorageNamespaceLike {
  local?: StorageAreaLike;
  sync?: StorageAreaLike;
}

function hasCredentials(account: AccountCredentials | undefined): boolean {
  return Boolean(account && (account.username || account.password));
}

export function createAccountStorage(
  storageNamespace: StorageNamespaceLike | null | undefined,
): StorageAreaLike | undefined {
  const localStore = storageNamespace?.local;
  const syncStore = storageNamespace?.sync;
  const primaryStore = localStore ?? syncStore;
  if (!primaryStore) {
    return undefined;
  }

  const removeLegacySyncCopy = async (key: string): Promise<void> => {
    if (!localStore || !syncStore || syncStore === localStore) {
      return;
    }
    try {
      await syncStore.remove?.(key);
    } catch {
      void 0;
    }
  };

  return {
    async get(key: string): Promise<AccountStorageData> {
      const localResponse = await primaryStore.get(key);
      if (hasCredentials(localResponse?.account)) {
        return localResponse;
      }

      if (
        key === "account" &&
        localStore &&
        syncStore &&
        syncStore !== localStore
      ) {
        try {
          const syncResponse = await syncStore.get(key);
          const legacyAccount = syncResponse?.account;
          if (hasCredentials(legacyAccount) && legacyAccount) {
            await localStore.set({ account: legacyAccount });
            await removeLegacySyncCopy(key);
            return { account: legacyAccount };
          }
        } catch {
          void 0;
        }
      }

      return localResponse ?? {};
    },
    async set(items: AccountStorageData): Promise<void> {
      await primaryStore.set(items);
      await removeLegacySyncCopy("account");
    },
    async remove(key: string): Promise<void> {
      if (typeof primaryStore.remove === "function") {
        await primaryStore.remove(key);
      } else {
        await primaryStore.set({ account: { username: "", password: "" } });
      }
      await removeLegacySyncCopy(key);
    },
  };
}

export const storageArea = createAccountStorage(extensionApi.storage);

export default storageArea;
