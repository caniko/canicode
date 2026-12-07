import { act, render, type Screen } from "../../../test/render";
import { jxlFixture } from "../../../test/jxlFixture";
import { expect, it, vi } from "vite-plus/test";
import type { SyntheticEvent } from "react";
import { decodeJxlToPng } from "../../lib/jxlDecoder";
import { AttachmentImage } from "./AttachmentImage";
import { decodeImagePreview } from "../files/decodeImagePreview";

vi.mock(import("../files/decodeImagePreview"), async (original) => ({
  decodeImagePreview: vi.fn((await original()).decodeImagePreview),
}));

const revokeUrl = vi.fn();
const bitmap = new Blob(["png"], { type: "image/png" });

function setup() {
  revokeUrl.mockReset();
  vi.mocked(decodeImagePreview).mockReset().mockResolvedValue(bitmap);
}

function image(screen: Screen) {
  const img = screen.container.querySelector("img");
  expect(img).not.toBeNull();
  return img!;
}

// Stands in for the browser failing to decode the current source.
async function failDecode(screen: Screen) {
  const img = image(screen);
  await act(() => {
    img.dispatchEvent(new Event("error"));
  });
  await act(() => vi.dynamicImportSettled());
  return img;
}

it.each([
  { name: "photo.HEIC", format: "heif" },
  { name: "scan.TIFF", format: "tiff" },
] as const)(
  "converts $name after native decoding fails and releases its preview",
  async ({ name, format }) => {
    setup();
    using _createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:jpeg");
    using _revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeUrl);
    await using screen = await render(
      <AttachmentImage src="https://environment.test/photo" name={name} />,
    );
    expect(decodeImagePreview).not.toHaveBeenCalled();
    await failDecode(screen);
    expect(image(screen).getAttribute("src")).toBe("blob:jpeg");
    expect(decodeImagePreview).toHaveBeenCalledWith(
      "https://environment.test/photo",
      format,
      expect.any(AbortSignal),
    );
    await screen.unmount();
    expect(revokeUrl).toHaveBeenCalledWith("blob:jpeg");
  },
);

const signedSrc = "/__jxl-preview-test__/signed?token=preview";

it.each([
  { container: false, name: "photo.JXL", mimeType: "application/octet-stream" },
  { container: true, name: "", mimeType: "image/jxl" },
])(
  "loads a PNG with the original dimensions (container: $container)",
  async ({ container, name, mimeType }) => {
    vi.mocked(decodeImagePreview).mockReset();
    const fetchOriginal = window.fetch.bind(window);
    using _fetch = vi
      .spyOn(window, "fetch")
      .mockImplementation((input, init) =>
        input === signedSrc
          ? Promise.resolve(new Response(jxlFixture(container)))
          : fetchOriginal(input, init),
      );
    const onLoad = vi.fn((event: SyntheticEvent<HTMLImageElement>) => [
      event.currentTarget.naturalWidth,
      event.currentTarget.naturalHeight,
    ]);
    await using screen = await render(
      <AttachmentImage src={signedSrc} name={name} mimeType={mimeType} onLoad={onLoad} />,
    );

    await vi.waitFor(() => expect(onLoad).toHaveReturnedWith([2, 1]));
    expect(image(screen).src).toMatch(/^blob:/);
  },
);

it("terminates a JPEG XL worker when the image changes mid-decode", async () => {
  vi.mocked(decodeImagePreview).mockReset();
  const fetchOriginal = window.fetch.bind(window);
  using _fetch = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) =>
      input === signedSrc
        ? Promise.resolve(new Response(jxlFixture()))
        : fetchOriginal(input, init),
    );
  const posted = Promise.withResolvers<void>();
  using _post = vi
    .spyOn(Worker.prototype, "postMessage")
    .mockImplementation(() => posted.resolve());
  using terminate = vi.spyOn(Worker.prototype, "terminate");
  await using screen = await render(<AttachmentImage src={signedSrc} name="old.jxl" />);
  await posted.promise;

  const canvas = document.createElement("canvas");
  canvas.width = 3;
  canvas.height = 2;
  const replacement = canvas.toDataURL();
  await screen.rerender(<AttachmentImage src={replacement} name="new.png" />);
  expect(terminate).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(image(screen).naturalWidth).toBe(3));
  expect(image(screen).src).toBe(replacement);
});

it("aborts reading a JPEG XL Blob before submitting the decode", async () => {
  const controller = new AbortController();
  using abortRead = vi.spyOn(FileReader.prototype, "abort");
  using postToWorker = vi.spyOn(Worker.prototype, "postMessage");
  const result = decodeJxlToPng(new Blob([jxlFixture()]), { signal: controller.signal });
  controller.abort();

  expect(abortRead).toHaveBeenCalledOnce();
  expect(await result).toBeNull();
  expect(postToWorker).not.toHaveBeenCalled();
});
