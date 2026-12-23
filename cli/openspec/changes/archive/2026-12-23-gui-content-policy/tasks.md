# Tasks

- [x] 1.1 The test of the exact policy of `/gui/` holds the complete policy. Run it on the old code, and see it fail
- [x] 1.2 The complete policy in `pageCsp`. Verify with the test of 1.1 and the tests of the GUI routes
- [x] 1.3 Serve the build of the app with `guiRoutes`, and run the browser tests of the app on it
- [x] 1.4 The session cookie opens no API route for a script, a worker, or a style. Verify with a test of the accepted values, the refused ones, an unknown one, and no header
- [x] 1.5 A failed read of `index.html` gives no policy to the next request. Verify with a test
