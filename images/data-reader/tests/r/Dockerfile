# R with the packages that write the files of the tests. Nothing ships it, and no gate builds it.
FROM rocker/r2u:24.04
RUN apt-get update -qq && apt-get install -y -qq r-cran-seuratobject r-bioc-singlecellexperiment r-cran-bit64
COPY make.R /make.R
CMD ["Rscript", "/make.R"]
