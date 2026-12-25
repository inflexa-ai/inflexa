# Design

## Decisions

- **One image, with the adapter in it.** A second image for Lambda would be another thing to test and to pin. The adapter is one static file in `/opt/extensions`, a folder that only Lambda reads.
- **No setting of the adapter in the image.** Its defaults fit: the port is 8080, and it waits until `GET /` gives a status below 500. The reader listens only after its lock works, thus an answer means ready. The mode of the answers (`response_stream`) must match the function URL, thus the deployment sets both in one place.
- **The workflow uses the runners of GitHub.** The build takes a minute, and the lock needs a real machine of each architecture, not an emulated one. The large runners of the sandbox images are not necessary.
- **A tag for each architecture is a plain manifest.** Lambda refuses an index, and an attestation of buildx makes one. Thus buildx adds none, and GitHub attests the digest after the push.
- **Both architectures or no joined tag.** The sandbox images publish without arm64 when it fails. The reader runs on arm64 in the cloud, thus a failure there must stop the publish.
- **No `latest` tag.** Each consumer pins a digest.

## Risks

- The emulator is not the real machine of Lambda: it does not prove that the lock works there, nor what memory the machine shows. The service refuses to start without the lock, thus the first start on Lambda answers this.
