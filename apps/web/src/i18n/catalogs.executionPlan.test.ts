import { expect, it } from "vite-plus/test";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

it("has the multi-thread preview tooltip in every web catalog", async () => {
  const key = "0be828336ddc6835";
  for (const locale of SUPPORTED_LOCALES) {
    const { default: catalog } = await import(`./translations/${locale}.json`);
    expect(catalog[key], locale).toEqual(
      locale === DEFAULT_LOCALE ? "Preview multi-thread plan" : expect.stringMatching(/\S/),
    );
  }
});
