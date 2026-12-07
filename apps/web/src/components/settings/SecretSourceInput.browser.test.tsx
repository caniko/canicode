import { SecretProviderId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SecretSourceInput } from "./SecretSourceInput";

it("lets a saved reference to a removed provider be replaced by a value", async () => {
  const onSecretChange = vi.fn();
  await using screen = await render(
    <SecretSourceInput
      aria-label="API key"
      value={{ provider: SecretProviderId.make("personal"), reference: "op://Private/OpenAI/key" }}
      sources={[]}
      onCommit={() => {}}
      onSecretChange={onSecretChange}
    />,
  );
  await expect
    .element(screen.getByRole("textbox", { name: "API key reference" }))
    .toHaveValue("op://Private/OpenAI/key");
  await userEvent.click(screen.getByRole("combobox", { name: "API key source" }));
  await userEvent.click(screen.getByRole("option", { name: "Value" }));
  expect(onSecretChange).toHaveBeenCalledExactlyOnceWith(undefined);
});
