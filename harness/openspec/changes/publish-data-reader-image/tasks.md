# Tasks

## 1. The image

- [x] 1.1 `dev.sh image` sends a call of a function URL through the emulator of AWS Lambda, and fails without the adapter
- [x] 1.2 The adapter in the runtime image, with a digest pin

## 2. The publish

- [x] 2.1 The workflow: tests on each architecture, a push of the image that ran, one joined tag, and a provenance for each digest
- [x] 2.2 `README.md`: how to publish, and what a function needs

## 3. Proof

- [x] 3.1 By hand: a read of a real H5AD file through the emulator as a stream gives the same bytes as the service, and no process of the adapter runs in the service
- [x] 3.2 A push and a join in a registry on this machine: the tag of one architecture is a plain manifest
