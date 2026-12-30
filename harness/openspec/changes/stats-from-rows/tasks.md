# Tasks

## 1. ROC, QQ, and line contracts

- [x] 1.1 Add the raw chart fields, the line aggregate, and the calculation facts. Test raw and finished chart parsing and the serialized facts union.
- [x] 1.2 Calculate the ROC coordinates and AUC. Compare Wisconsin Diagnostic Breast Cancer mean radius against scikit-learn ROC points and AUC within 1e-12. Test invalid class inputs.
- [x] 1.3 Calculate QQ coordinates and preserve source row selection. Compare p values from Pearson correlation tests on R airquality to qqman within 1e-12. Test both sample sizes and selection with filters and ties.
- [x] 1.4 Calculate line means by x and group. Compare means on R ChickWeight by Time and Diet to R aggregate within 1e-12. Test the finished line.

## 2. Shared chart result

- [x] 2.1 Test the workbench and agent result after filters. Test the refusals, calculation facts, and reset of calculated axes after a view edit.
- [x] 2.2 Do the static checks and run the changed test files.

## Workflow follow-up

- Sync the spec, archive the change, and remove this change's archive folder in the last commit.
