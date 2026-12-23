"""The tissue of the sample S01 as slides, and a phantom as radiology volumes."""

import re

import imagecodecs
import nibabel as nib
import nrrd
import numpy as np
import tifffile
import zarr
from ome_zarr.format import FormatV05
from ome_zarr.writer import write_multiscale
from pydicom import Dataset, FileDataset, dcmwrite
from pydicom.encaps import encapsulate
from pydicom.sequence import Sequence
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, JPEGBaseline8Bit, MRImageStorage, VLWholeSlideMicroscopyImageStorage, generate_uid
from pylibCZIrw import czi

from project import Project
from study import IMMUNE, MICRONS_PER_PIXEL, SEED, SLIDE, Study

CHANNELS = ["DAPI", "PanCK", "CD45"]
TILE = 256
LEVELS = 3
SLICES, SIDE = 24, 64
SPACING = (2.5, 1.5, 1.5)
ORIGIN = (-47.25, -40.0, 100.0)


def uid(*names: str) -> str:
    return generate_uid(entropy_srcs=["inflexa sample project", *names])


def discs(study: Study, radius: float, include) -> np.ndarray:
    """A soft disc for each cell of the sample S01 that `include` takes, from 0 to 1."""
    plane = np.zeros((SLIDE, SLIDE), dtype=np.float32)
    yy, xx = np.mgrid[-20:21, -20:21]
    disc = np.clip(radius - np.hypot(yy, xx), 0, 3).astype(np.float32) / 3
    for (x, y), kind in zip(study.position[study.sample == "S01"], study.cell_type[study.sample == "S01"], strict=True):
        if not include(kind):
            continue
        cx, cy = int(x), int(np.clip(y, 21, SLIDE - 22))
        window = plane[cy - 20 : cy + 21, cx - 20 : cx + 21]
        np.maximum(window, disc, out=window)
    return plane


def fluorescence(study: Study) -> np.ndarray:
    """Channel, y, x in 16 bits."""
    planes = [
        discs(study, 7, lambda _: True) * 30_000,
        discs(study, 13, lambda kind: kind == "Epithelial") * 18_000,
        discs(study, 11, lambda kind: kind in IMMUNE) * 12_000,
    ]
    return np.stack(planes).astype(np.uint16)


def stained(study: Study) -> np.ndarray:
    """The same cells as a stain in red, green, and blue."""
    image = np.full((SLIDE, SLIDE, 3), (243, 238, 243), dtype=np.float32)
    for radius, color in ((14, (226, 160, 190)), (7, (96, 62, 140))):
        cover = discs(study, radius, lambda _: True)[..., None]
        image = image * (1 - cover) + np.array(color, dtype=np.float32) * cover
    return image.astype(np.uint8)


def pyramid(image: np.ndarray, y: int, x: int, levels: int = LEVELS) -> list[np.ndarray]:
    result = [image]
    for _ in range(levels - 1):
        step = [slice(None)] * image.ndim
        step[y] = step[x] = slice(None, None, 2)
        result.append(result[-1][tuple(step)])
    return result


def write_ome(project: Project, study: Study) -> None:
    levels = pyramid(fluorescence(study), 1, 2)
    name = "images/S01_fluorescence.ome.tiff"
    options = {"tile": (TILE, TILE), "compression": "adobe_deflate", "photometric": "minisblack"}
    metadata = {
        "axes": "CYX",
        "Channel": {"Name": CHANNELS},
        "PhysicalSizeX": MICRONS_PER_PIXEL,
        "PhysicalSizeY": MICRONS_PER_PIXEL,
        "UUID": "urn:uuid:00000000-0000-4000-8000-000000000001",
    }
    with tifffile.TiffWriter(project.path(name), ome=True) as file:
        file.write(levels[0], subifds=LEVELS - 1, metadata=metadata, **options)
        for level in levels[1:]:
            file.write(level, subfiletype=1, **options)
    expect = {
        "shapes": [list(level.shape) for level in levels],
        "channels": CHANNELS,
        "micronsPerPixel": MICRONS_PER_PIXEL,
        "max": [int(plane.max()) for plane in levels[0]],
    }
    project.add(name, "ome-tiff", "image-tiles", "Bright nuclei on black in DAPI, a band of cells in PanCK, and single cells in CD45.", expect=expect)

    name = "images/S01_fluorescence.zarr"
    scales = [[{"type": "scale", "scale": [1.0, MICRONS_PER_PIXEL * 2**i, MICRONS_PER_PIXEL * 2**i]}] for i in range(LEVELS)]
    axes = [{"name": "c", "type": "channel"}, {"name": "y", "type": "space", "unit": "micrometer"}, {"name": "x", "type": "space", "unit": "micrometer"}]
    window = {"min": 0, "max": 65535, "start": 0, "end": 30000}
    omero = {
        "channels": [
            {"label": label, "color": color, "active": True, "window": window} for label, color in zip(CHANNELS, ("0000FF", "00FF00", "FF0000"), strict=True)
        ]
    }
    group = zarr.open_group(str(project.path(name)), mode="w", zarr_format=3)
    write_multiscale(levels, group, fmt=FormatV05(), axes=axes, coordinate_transformations=scales, storage_options={"chunks": (1, TILE, TILE)}, name="S01")
    group.attrs["ome"] = {**group.attrs["ome"], "omero": omero}
    project.add(
        name,
        "ome-zarr",
        "image-tiles",
        "The same picture as images/S01_fluorescence.ome.tiff.",
        dataset="zarr",
        expect={**expect, "omeVersion": "0.5", "zarrFormat": 3},
    )


def write_slides(project: Project, study: Study) -> None:
    levels = pyramid(stained(study), 0, 1)
    see = "Purple nuclei in pink cells on a light ground, sharp at each zoom."
    jpeg = {"tile": (TILE, TILE), "compression": "jpeg", "compressionargs": {"level": 85}, "photometric": "rgb", "metadata": None, "software": False}
    centimeter = 10_000 / MICRONS_PER_PIXEL

    name = "images/S01_stain.tif"
    with tifffile.TiffWriter(project.path(name)) as file:
        for i, level in enumerate(levels):
            file.write(level, subfiletype=int(i > 0), resolution=(centimeter / 2**i, centimeter / 2**i), resolutionunit="CENTIMETER", **jpeg)
    expect = {"levels": [[level.shape[1], level.shape[0]] for level in levels]}
    project.add(name, "tiled-tiff", "image-tiles", see, expect=expect)

    name = "images/S01_stain.svs"
    head = f"Aperio Image Library v0.0.0 (invented)\r\n{SLIDE}x{SLIDE} [0,0 {SLIDE}x{SLIDE}] ({TILE}x{TILE}) JPEG/RGB Q=85"
    with tifffile.TiffWriter(project.path(name)) as file:
        file.write(levels[0], description=f"{head}|AppMag = 20|MPP = {MICRONS_PER_PIXEL}", **jpeg)
        # The second page of the format is a thumbnail in strips.
        file.write(levels[2], description=f"{head} -> 256x256 - ", compression="jpeg", photometric="rgb", rowsperstrip=64, metadata=None, software=False)
        for level in levels[1:]:
            file.write(level, subfiletype=1, description=f"{head} -> {level.shape[1]}x{level.shape[0]} JPEG/RGB Q=85", **jpeg)
    project.add(name, "svs", "image-tiles", see, expect={**expect, "micronsPerPixel": MICRONS_PER_PIXEL})

    folder = "images/S01_stain_dicom"
    for i, level in enumerate(levels):
        write_slide_instance(project, f"{folder}/level_{i}.dcm", level, i)
    project.add(folder, "dicom-wsi", "image-tiles", see, dataset="dicom", expect=expect)

    name = "images/overview.czi"
    with czi.create_czi(str(project.path(name)), exist_ok=True, compression_options="zstd1:ExplicitLevel=3") as file:
        file.write(levels[1][:, :, ::-1].copy())
        file.write_metadata("S01", scale_x=1e-6, scale_y=1e-6)
    path = project.root / name
    path.write_bytes(fixed_czi(path.read_bytes()))
    project.add(
        name,
        "czi",
        "summary",
        "The facts of the file and the download. No viewer reads the format.",
        expect={"width": levels[1].shape[1], "height": levels[1].shape[0]},
    )

    project.cut("images/broken/cut.ome.tiff", "images/S01_fluorescence.ome.tiff")
    project.add("images/broken/cut.ome.tiff", "ome-tiff", "image-tiles", "The viewer says that it cannot read the file.", state="cut")
    tifffile.imwrite(project.path("images/broken/float_volume.tif"), np.zeros((4, 8, 8), dtype=np.float64), metadata=None, software=False)
    project.add(
        "images/broken/float_volume.tif",
        "tiled-tiff",
        "image-tiles",
        "The viewer says that it does not know the layout: the file has no tiles and holds numbers of 64 bits.",
        state="refused",
    )


def fixed_czi(content: bytes) -> bytes:
    """The writer gives each file random IDs: two in the header segment, and one in the metadata."""
    data = bytearray(content)
    if data[:10] != b"ZISRAWFILE":
        raise SystemExit("the CZI file does not start with its header segment")
    # Major, minor, and two reserved integers of the header are 16 bytes, after the 32 bytes of the segment. Two IDs come next.
    data[48:80] = bytes(range(1, 17)) * 2
    return re.sub(rb"(?<=<RetilingId>)[^<]{36}", b"00000000-0000-4000-8000-000000000003", bytes(data))


def instance(project: Project, name: str, storage: str, syntax: str, series: str, number: int) -> FileDataset:
    meta = Dataset()
    meta.MediaStorageSOPClassUID = storage
    meta.MediaStorageSOPInstanceUID = uid(series, str(number))
    meta.TransferSyntaxUID = syntax
    meta.ImplementationClassUID = uid("implementation")
    data = FileDataset(str(project.path(name)), {}, file_meta=meta, preamble=b"\0" * 128)
    data.SOPClassUID, data.SOPInstanceUID = storage, meta.MediaStorageSOPInstanceUID
    data.PatientName, data.PatientID, data.PatientBirthDate, data.PatientSex = "Invented^S01", "S01", "", "O"
    data.StudyInstanceUID, data.SeriesInstanceUID, data.FrameOfReferenceUID = uid("study"), uid(series), uid(series, "frame")
    data.StudyDate = data.SeriesDate = data.ContentDate = data.AcquisitionDate = "20260101"
    data.StudyTime = data.SeriesTime = data.ContentTime = data.AcquisitionTime = "120000"
    data.AcquisitionDateTime = "20260101120000"
    data.StudyID, data.AccessionNumber, data.ReferringPhysicianName, data.PositionReferenceIndicator = "1", "", "", ""
    data.Manufacturer, data.ManufacturerModelName, data.DeviceSerialNumber, data.SoftwareVersions = "Invented", "Generator", "0", "0"
    data.SeriesNumber, data.InstanceNumber = 1, number
    return data


def write_slide_instance(project: Project, name: str, level: np.ndarray, index: int) -> None:
    height, width = level.shape[:2]
    tiles = [level[y : y + TILE, x : x + TILE] for y in range(0, height, TILE) for x in range(0, width, TILE)]
    data = instance(project, name, VLWholeSlideMicroscopyImageStorage, JPEGBaseline8Bit, "slide", index + 1)
    data.Modality = "SM"
    data.ImageType = ["ORIGINAL" if index == 0 else "DERIVED", "PRIMARY", "VOLUME", "NONE" if index == 0 else "RESAMPLED"]
    data.ImagedVolumeWidth = data.ImagedVolumeHeight = SLIDE * MICRONS_PER_PIXEL / 1000
    data.ImagedVolumeDepth = 0.001
    data.TotalPixelMatrixColumns, data.TotalPixelMatrixRows = width, height
    origin = Dataset()
    origin.XOffsetInSlideCoordinateSystem, origin.YOffsetInSlideCoordinateSystem = 10.0, 10.0
    data.TotalPixelMatrixOriginSequence = Sequence([origin])
    data.ImageOrientationSlide = [0, 1, 0, 1, 0, 0]
    data.SamplesPerPixel, data.PhotometricInterpretation, data.PlanarConfiguration = 3, "YBR_FULL_422", 0
    data.NumberOfFrames, data.Rows, data.Columns = len(tiles), TILE, TILE
    data.BitsAllocated, data.BitsStored, data.HighBit, data.PixelRepresentation = 8, 8, 7, 0
    data.BurnedInAnnotation, data.SpecimenLabelInImage, data.FocusMethod, data.ExtendedDepthOfField = "NO", "NO", "AUTO", "NO"
    data.VolumetricProperties, data.DimensionOrganizationType = "VOLUME", "TILED_FULL"
    data.LossyImageCompression, data.LossyImageCompressionRatio, data.LossyImageCompressionMethod = "01", 10, "ISO_10918_1"
    data.ContainerIdentifier, data.IssuerOfTheContainerIdentifierSequence = "S01", Sequence([])
    kind = Dataset()
    kind.CodeValue, kind.CodingSchemeDesignator, kind.CodeMeaning = "433466003", "SCT", "Microscope slide"
    data.ContainerTypeCodeSequence = Sequence([kind])
    specimen = Dataset()
    specimen.SpecimenIdentifier, specimen.SpecimenUID, specimen.IssuerOfTheSpecimenIdentifierSequence, specimen.SpecimenPreparationSequence = (
        "S01",
        uid("specimen"),
        Sequence([]),
        Sequence([]),
    )
    data.SpecimenDescriptionSequence, data.AcquisitionContextSequence = Sequence([specimen]), Sequence([])
    light = Dataset()
    code = Dataset()
    code.CodeValue, code.CodingSchemeDesignator, code.CodeMeaning = "111744", "DCM", "Brightfield illumination"
    light.IlluminationTypeCodeSequence, light.OpticalPathIdentifier = Sequence([code]), "1"
    color = Dataset()
    color.CodeValue, color.CodingSchemeDesignator, color.CodeMeaning = "414298005", "SCT", "Full Spectrum"
    light.IlluminationColorCodeSequence = Sequence([color])
    light.ICCProfile, light.ObjectiveLensPower = imagecodecs.cms_profile("srgb"), 20
    data.OpticalPathSequence, data.NumberOfOpticalPaths, data.TotalPixelMatrixFocalPlanes = Sequence([light]), 1, 1
    organization = Dataset()
    organization.DimensionOrganizationUID = uid("slide", "dimension")
    data.DimensionOrganizationSequence = Sequence([organization])
    shared, measures, frame = Dataset(), Dataset(), Dataset()
    spacing = MICRONS_PER_PIXEL * 2**index / 1000
    measures.PixelSpacing, measures.SliceThickness, measures.SpacingBetweenSlices = [spacing, spacing], 0.001, 0.001
    frame.FrameType = data.ImageType
    path = Dataset()
    path.OpticalPathIdentifier = "1"
    shared.PixelMeasuresSequence, shared.WholeSlideMicroscopyImageFrameTypeSequence, shared.OpticalPathIdentificationSequence = (
        Sequence([measures]),
        Sequence([frame]),
        Sequence([path]),
    )
    data.SharedFunctionalGroupsSequence = Sequence([shared])
    data.PixelData = encapsulate(
        [imagecodecs.jpeg_encode(tile, level=85, colorspace="rgb", outcolorspace="ycbcr", subsampling="422") for tile in map(np.ascontiguousarray, tiles)]
    )
    data["PixelData"].VR = "OB"
    dcmwrite(project.root / name, data, enforce_file_format=True)


def phantom(slices: int) -> np.ndarray:
    """Slice, y, x in Hounsfield units: a body, a spine, and a round lesion."""
    z, y, x = np.mgrid[0:slices, 0:SIDE, 0:SIDE]
    z = z * SLICES / slices
    volume = np.full((slices, SIDE, SIDE), -1000, dtype=np.int16)
    volume[((x - 32) / 27) ** 2 + ((y - 32) / 20) ** 2 < 1] = 40
    volume[(x - 32) ** 2 + (y - 45) ** 2 < 16] = 700
    volume[(x - 22) ** 2 + (y - 28) ** 2 + (1.6 * (z - 14)) ** 2 < 49] = 120
    return volume


def write_radiology(project: Project) -> None:
    volume = phantom(SLICES)
    # The names of the files do not give the order of the slices.
    order = np.random.default_rng([SEED, 2]).permutation(SLICES)
    for number, index in enumerate(order, start=1):
        name = f"radiology/ct/IM{number:04d}.dcm"
        data = instance(project, name, CTImageStorage, ExplicitVRLittleEndian, "ct", int(index) + 1)
        volume_instance(data, volume[index] + 1024, int(index), "CT", SPACING[0])
        data.RescaleIntercept, data.RescaleSlope, data.RescaleType, data.KVP = -1024, 1, "HU", 120
        data.WindowCenter, data.WindowWidth = 40, 400
        dcmwrite(project.root / name, data, enforce_file_format=True)
    expect = {"slices": SLICES, "rows": SIDE, "columns": SIDE, "spacing": list(SPACING), "min": -1000, "max": 700}
    see = "A gray body with a white spine. A round lesion on one side is largest at slice 15."
    project.add("radiology/ct", "dicom-series", "slices", see, dataset="dicom", group="series", expect={**expect, "window": [40, 400]})

    magnetic = np.select([phantom(12) == value for value in (40, 700, 120)], [300, 80, 600], 0)
    for index in range(12):
        name = f"radiology/mr/IM{index + 1:04d}.dcm"
        data = instance(project, name, MRImageStorage, ExplicitVRLittleEndian, "mr", index + 1)
        volume_instance(data, magnetic[index], index, "MR", 5.0)
        data.ScanningSequence, data.SequenceVariant, data.ScanOptions, data.MRAcquisitionType = "SE", "NONE", "", "2D"
        data.EchoTime, data.EchoTrainLength, data.RepetitionTime = 90, 1, 3000
        data.WindowCenter, data.WindowWidth = 300, 600
        dcmwrite(project.root / name, data, enforce_file_format=True)
    project.add(
        "radiology/mr",
        "dicom-series",
        "slices",
        "The same body with a dark spine and a bright lesion.",
        dataset="dicom",
        group="series",
        expect={"slices": 12, "rows": SIDE, "columns": SIDE, "spacing": [5.0, 1.5, 1.5], "min": 0, "max": 600},
    )

    # DICOM counts to the left and to the back of the patient, and NIfTI to the right and to the front.
    affine = np.array([[-SPACING[2], 0, 0, -ORIGIN[0]], [0, -SPACING[1], 0, -ORIGIN[1]], [0, 0, SPACING[0], ORIGIN[2]], [0, 0, 0, 1]])
    image = nib.Nifti1Image(volume.transpose(2, 1, 0), affine)
    image.header.set_xyzt_units("mm")
    project.gzip("radiology/ct.nii.gz", image.to_bytes())
    project.add("radiology/ct.nii.gz", "nifti", "slices", see, expect=expect)
    header = {
        "space": "left-posterior-superior",
        "space directions": np.diag(SPACING[::-1]),
        "space origin": np.array(ORIGIN),
        "kinds": ["domain"] * 3,
        "encoding": "gzip",
    }
    nrrd.write(str(project.path("radiology/ct.nrrd")), volume.transpose(2, 1, 0), header, index_order="F")
    path = project.root / "radiology/ct.nrrd"
    path.write_bytes(re.sub(rb"# This NRRD file was generated by pynrrd\n# on [^\n]*\n", b"", path.read_bytes()))
    project.add("radiology/ct.nrrd", "nrrd", "slices", see, expect=expect)
    project.cut("radiology/broken/cut.nii.gz", "radiology/ct.nii.gz")
    project.add("radiology/broken/cut.nii.gz", "nifti", "slices", "The viewer says that it cannot read the file.", state="cut")


def volume_instance(data: Dataset, pixels: np.ndarray, index: int, modality: str, distance: float) -> None:
    data.Modality, data.ImageType = modality, ["ORIGINAL", "PRIMARY", "AXIAL"]
    data.ImagePositionPatient = [ORIGIN[0], ORIGIN[1], ORIGIN[2] + distance * index]
    data.ImageOrientationPatient = [1, 0, 0, 0, 1, 0]
    data.PixelSpacing, data.SliceThickness, data.SpacingBetweenSlices = [SPACING[1], SPACING[2]], distance, distance
    data.Rows, data.Columns, data.SamplesPerPixel, data.PhotometricInterpretation = SIDE, SIDE, 1, "MONOCHROME2"
    data.BitsAllocated, data.BitsStored, data.HighBit, data.PixelRepresentation = 16, 16, 15, 0
    data.PixelData = pixels.astype("<u2").tobytes()
    data["PixelData"].VR = "OW"


def write_images(project: Project, study: Study) -> None:
    write_ome(project, study)
    write_slides(project, study)
    write_radiology(project)
