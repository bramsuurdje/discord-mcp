# Vendored PP-OCRv6 tiny

Source: [snowfluke/ppu-paddle-ocr-models](https://huggingface.co/snowfluke/ppu-paddle-ocr-models), revision `b703cc4d45acb2fd6efa0f1de1abc2c6d2938730` (2026-12-08). License: Apache-2.0 (`LICENSE`, copied from the same revision).

These are the models behind `V6_TINY_MODEL` of `ppu-paddle-ocr`, which would otherwise download them on first use. `src/images/reader.ts` loads them from here, so reading an image needs no network.

| File                    | Upstream path                           | SHA-256                                                            |
| ----------------------- | --------------------------------------- | ------------------------------------------------------------------ |
| `PP-OCRv6_tiny_det.ort` | `detection/ort/PP-OCRv6_tiny_det.ort`   | `2816e82d26a09d6af722492f80f3059d458377c084eca88f34d84ddf9b385580` |
| `PP-OCRv6_tiny_rec.ort` | `recognition/ort/PP-OCRv6_tiny_rec.ort` | `efc46adf1bde1e05b58748268abb0e71791bfa8616c435676bbca13d1ea47767` |
| `ppocrv6_tiny_dict.txt` | `recognition/ppocrv6_tiny_dict.txt`     | `2f3717bbd530b681b6db3be35cc485e8a41a932b9558b833986bf0894eb21f2d` |

The recognition model and the dictionary belong together: replace both or neither.

## Local deviations

None.
