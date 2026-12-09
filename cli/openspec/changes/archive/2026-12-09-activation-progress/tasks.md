# Tasks

## 1. The state

- [x] 1.1 Add the optional `download` to the `checking` state of `LicenseState`. Done when: the type check passes.
- [x] 1.2 Give `installBundle` an optional `onProgress` with `DownloadProgress` events and the total of `declaredContentLength`. Done when: a bundle test sees the events of a download, and none for an HTTP error.
- [x] 1.3 Write the progress into the `checking` state of the gate, only while the state is `checking`. Done when: a gate test sees the progress during a download, none during the extract, and no `checking` after a sign-out before the bucket answers.

## 2. The page

- [x] 2.1 Show the "or" line in place of the border line. Done when: a page test finds the "or" line between the sign-in and the key form.
- [x] 2.2 Show the progress bar, the bytes, and the download text during a download. Done when: a screenshot shows it.
- [x] 2.3 Remove each terminal command from the text of the page. Done when: a page test finds no `inflexa gui`.

## 3. Verification

- [x] 3.1 Run the tests of the license module and the GUI route. Done when: they pass.
- [x] 3.2 Take the screenshots of the "or" line and of a download. Done when: the report links them.
