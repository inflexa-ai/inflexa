## Decisions

**The width comes from the caller.** A method that finds the width itself, and that compares a whole part with its noise, found nothing in 3 of 9 full parts of a public tonsil image. A width is a choice, and it changes the count: against the count by hand, 30 % too small gives 13 to 48 % more objects, and 40 % too large gives from 24 % fewer to 10 % more. The median error of one image is then 14 to 50 %. Thus the caller names it, and the answer gives the median width that it found.

**Each step is local.** The ground, the top, the mean, and the noise come from the surroundings of a place, at most 4 times the largest width away. Thus an object is the same in two parts, and the middle alone says to which part it belongs. In 7 images cut into parts of 256 pixels, each one gave the same objects as one read. No client joins doubles.

**The numbers of the method** were set on training images of BBBC039 and S-BSST265, and by eye on the tonsil. The images below did not set them. After the first test, two faults were repaired: whole numbers have a noise of rounding, and a gap that a crowd encloses is no hole. The table holds for a range that fits: for S-BSST265, DSB2018, BBBC020, and BBBC007 it comes from the outlines by hand of the same image, from 0.5 to 1.6 times their median width (for the fly nuclei, 0.65 of the cell). The other sets have one range for all their images.

| Images | By hand | All together | Median error of one image | Worst image |
| --- | --- | --- | --- | --- |
| Cultured cells (BBBC039 test, 50) | 5,720 | -12 % | 11 % | 69 to 20: nuclei that fell apart |
| Mixed with tissue (S-BSST265 test, 37) | 5,086 | -3 % | 7 % | 20 to 30: a giant nucleus |
| Many sources (DSB2018 test, 50) | 2,460 | -10 % | 11 % | 11 to 17 |
| HeLa (31) | 5,658 | -4 % | 5 % | 93 to 82 |
| Stem cells (GOWT1, 31) | 769 | -19 % | 21 % | 30 to 20: very dim nuclei |
| Macrophage nuclei (BBBC020, 19) | 652 | +21 % | 22 % | the hand skips nuclei at the border |
| Fly nuclei (BBBC007, 12), **the worst set** | 852 | +66 % | 71 % | 49 to 98: bright spots in a small nucleus |
| Fly cells that touch (BBBC007, 20), no nuclei | 2,085 | -20 % | 30 % | outlines are wrong |

Settings that join the spots of the fly nuclei also join the nuclei of tissue. Tissue is the more frequent question, thus the settings stay.

**The limit of a positive object** is computed in the harness, over the objects of all parts. On the tonsil image, a limit 20 % lower or higher moved the share of one channel from 32 % to 9 %. Thus each share comes with its limit, who set it, and its range between both other limits.

**A ring around each object**, because CD8 is on the skin of a cell and not in its nucleus.
