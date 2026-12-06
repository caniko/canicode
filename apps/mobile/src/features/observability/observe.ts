import type { ErrorUtils } from "react-native";
import { recordLocalCrash } from "./crash-log";

const errorUtils: ErrorUtils | undefined = Reflect.get(globalThis, "ErrorUtils");
if (errorUtils) {
  const previous = errorUtils.getGlobalHandler();
  errorUtils.setGlobalHandler((error: unknown, isFatal: boolean) => {
    if (isFatal) recordLocalCrash(error);
    previous(error, isFatal);
  });
}
