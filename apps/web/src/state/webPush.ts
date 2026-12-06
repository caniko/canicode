import { serverEnvironment } from "./server";

export const webPushGetPublicKey = serverEnvironment.getWebPushPublicKey;
export const webPushSubscribe = serverEnvironment.subscribeWebPush;
export const webPushUnsubscribe = serverEnvironment.unsubscribeWebPush;
