These offline vocabularies are derived from OpenAI's MIT-licensed tiktoken. Each compressed file stores a rank-ordered sequence of one-byte token lengths followed by token bytes. The SHA-256 hashes below identify the upstream distributions before repacking.

- [cl100k_base](https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken) — `223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7`
- [o200k_base](https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken) — `446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d`

The model mapping follows the [official encoding registry](https://github.com/openai/tiktoken/blob/main/tiktoken/model.py). An unrecognized model uses the labeled coarse estimate.
