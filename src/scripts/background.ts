import { connectLiveReload } from "./livereload";

if (typeof __DEV__ !== "undefined" && __DEV__) {
  connectLiveReload();
}
