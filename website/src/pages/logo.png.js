import sharp from "sharp";

// Render the same logo in a format supported by social link previews.
export async function GET() {
  const image = await sharp("../docs/logo.svg", { density: 432 })
    .resize(400, 400)
    .extend({ top: 56, bottom: 56, left: 56, right: 56, background: "#fff" })
    .flatten({ background: "#fff" })
    .png()
    .toBuffer();
  return new Response(image, { headers: { "Content-Type": "image/png" } });
}
