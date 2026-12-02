// Each validation runs in a fresh, memory-limited WebAssembly instance.
#define WUFFS_IMPLEMENTATION
#define WUFFS_CONFIG__STATIC_FUNCTIONS
#define WUFFS_CONFIG__MODULES
#define WUFFS_CONFIG__MODULE__BASE
#define WUFFS_CONFIG__MODULE__ADLER32
#define WUFFS_CONFIG__MODULE__CRC32
#define WUFFS_CONFIG__MODULE__DEFLATE
#define WUFFS_CONFIG__MODULE__ZLIB
#define WUFFS_CONFIG__MODULE__PNG
#define WUFFS_CONFIG__MODULE__JPEG
#define WUFFS_CONFIG__MODULE__VP8
#define WUFFS_CONFIG__MODULE__WEBP
#include "wuffs-v0.4.c"

int validate(uint8_t* data, size_t size, uint32_t expected_width, uint32_t expected_height) {
  wuffs_base__io_buffer src = wuffs_base__ptr_u8__reader(data, size, true);
  wuffs_base__image_decoder* decoder;
  switch (wuffs_base__magic_number_guess_fourcc(src.data, true)) {
    case WUFFS_BASE__FOURCC__JPEG:
      decoder = wuffs_jpeg__decoder__alloc_as__wuffs_base__image_decoder();
      break;
    case WUFFS_BASE__FOURCC__PNG:
      decoder = wuffs_png__decoder__alloc_as__wuffs_base__image_decoder();
      break;
    case WUFFS_BASE__FOURCC__WEBP:
      decoder = wuffs_webp__decoder__alloc_as__wuffs_base__image_decoder();
      break;
    default:
      return 0;
  }
  wuffs_base__image_config config = {0};
  if (!decoder || wuffs_base__image_decoder__decode_image_config(decoder, &config, &src).repr) return 0;
  uint32_t width = wuffs_base__pixel_config__width(&config.pixcfg);
  uint32_t height = wuffs_base__pixel_config__height(&config.pixcfg);
  uint64_t pixels = (uint64_t)width * height;
  if (!pixels || width != expected_width || height != expected_height ||
      width > 16384 || height > 16384 || pixels > 50000000) return 0;

  wuffs_base__pixel_config__set(&config.pixcfg, WUFFS_BASE__PIXEL_FORMAT__BGRA_NONPREMUL,
                                WUFFS_BASE__PIXEL_SUBSAMPLING__NONE, width, height);
  size_t pixel_bytes = (size_t)(pixels * 4);
  wuffs_base__slice_u8 output = wuffs_base__make_slice_u8(calloc(1, pixel_bytes), pixel_bytes);
  wuffs_base__pixel_buffer pixbuf = {0};
  if (!output.ptr || wuffs_base__pixel_buffer__set_from_slice(&pixbuf, &config.pixcfg, output).repr) return 0;
  uint64_t scratch_bytes = wuffs_base__image_decoder__workbuf_len(decoder).max_incl;
  if (scratch_bytes > 384 * 1024 * 1024) return 0;
  wuffs_base__slice_u8 scratch = wuffs_base__make_slice_u8(malloc(scratch_bytes), scratch_bytes);
  if (scratch_bytes && !scratch.ptr) return 0;

  uint64_t decoded_pixels = 0;
  for (;;) {
    wuffs_base__frame_config frame = {0};
    wuffs_base__status status = wuffs_base__image_decoder__decode_frame_config(decoder, &frame, &src);
    if (status.repr == wuffs_base__note__end_of_data) return decoded_pixels != 0;
    if (status.repr) return 0;
    wuffs_base__rect_ie_u32 bounds = wuffs_base__frame_config__bounds(&frame);
    decoded_pixels += (uint64_t)wuffs_base__rect_ie_u32__width(&bounds) *
                      wuffs_base__rect_ie_u32__height(&bounds);
    if (decoded_pixels > 50000000) return 0;
    if (wuffs_base__image_decoder__decode_frame(decoder, &pixbuf, &src,
            WUFFS_BASE__PIXEL_BLEND__SRC, scratch, NULL).repr) return 0;
  }
}
