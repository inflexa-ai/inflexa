## 1. Old inflexa

- [x] 1.1 After a failed `inflexa gui`, read `inflexa --help`, and when it lists no `gui`, run `inflexa upgrade` once and `inflexa gui` again
- [x] 1.2 Add the output of the upgrade to the dialog when the second `gui` fails
- [x] 1.3 Remove terminal escape sequences from the text of the dialog

## 2. Tests

- [x] 2.1 Test none installed, a current one, an old one that the upgrade fixes, an old Homebrew one, a current one whose gui fails, and the escape removal
