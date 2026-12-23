# Makes the H5Seurat file of the tests from an object of `make.R`. Run `make.R` first.
#
#   docker build --tag data-reader-rdisk --file images/data-reader/tests/r/Dockerfile.disk images/data-reader/tests/r
#   docker run --rm --volume "$PWD/images/data-reader/tests/r:/out" data-reader-rdisk
suppressPackageStartupMessages({ library(SeuratObject); library(SeuratDisk) })
# SeuratDisk calls a function that newer versions of SeuratObject removed.
assignInNamespace(".Deprecate", function(...) invisible(NULL), "SeuratObject")
object <- readRDS("/out/seurat_v3.rds")
SaveH5Seurat(object, "/out/seurat.h5seurat", overwrite = TRUE, verbose = FALSE)
