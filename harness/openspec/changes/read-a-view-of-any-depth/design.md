# Design

## Decisions

1. **One measure of JSON.** The reader uses `measureJson`, which has its own stack and stops at the limit. Thus the work before the refusal does not grow with the depth, the width, or the length of a string. The call stack does not grow. The measure is in `contracts/json-size.ts`, because a contract loads no module outside `contracts/`, and `run_script` imports it from there.
2. **The measure is equal to the length of `JSON.stringify`.** A view that passed before passes now, and a view that failed the limit still fails it. The new argument `exact` counts the escapes of a string, and it writes only a string that fits without them. `run_script` keeps its measure without escapes, because its strings can be some MiB long.
3. **No separate limit for the depth.** Each level has two characters or more, thus the limit of the text bounds the depth too. The schema of a view is not recursive, thus it reads such a value with a fixed depth.
4. **`isTooDeep` of the workbench state stays as it is.** It reads a text that is already written, for the limit of the database.
