import type * as ClerkSdk from "@clerk/react";
import type { ComponentProps } from "react";

export type ClerkProviderProps = ClerkSdk.ClerkProviderProps;

const readSignedOutToken = () => Promise.resolve(null);
const signedOutAuth = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  getToken: readSignedOutToken,
} satisfies Pick<
  ReturnType<typeof ClerkSdk.useAuth>,
  "isLoaded" | "isSignedIn" | "userId" | "getToken"
>;

const readAuth: (...args: Parameters<typeof ClerkSdk.useAuth>) => typeof signedOutAuth = () =>
  signedOutAuth;

const doNothing = () => undefined;
const disabledClerk = {
  status: "error",
  session: null,
  addListener: () => doNothing,
  openSignIn: doNothing,
  openUserProfile: doNothing,
  signOut: () => Promise.resolve(),
} satisfies Pick<
  ReturnType<typeof ClerkSdk.useClerk>,
  "status" | "session" | "addListener" | "openSignIn" | "openUserProfile" | "signOut"
>;

const readClerk = () => disabledClerk;

export { readAuth as useAuth, readClerk as useClerk };

export function ClerkProvider({ children }: ClerkProviderProps) {
  return children;
}

const HiddenUserButton: (props: ComponentProps<typeof ClerkSdk.UserButton>) => null = () => null;
const HiddenUserProfilePage: (
  props: ComponentProps<typeof ClerkSdk.UserButton.UserProfilePage>,
) => null = () => null;

export const UserButton = Object.assign(HiddenUserButton, {
  UserProfilePage: HiddenUserProfilePage,
});
