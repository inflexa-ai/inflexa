## ADDED Requirements

### Requirement: The numbers of an image

The read `measure` SHALL give the count, the sum, the smallest, and the largest number of each asked channel in a shape, or in the image without the shape. A pixel SHALL belong to the shape by its middle. A pixel that is no number SHALL NOT count. The places SHALL be in pixels of the full image.

#### Scenario: A free shape and the rest
- **WHEN** a client asks with a free shape, and again with `exclude`
- **THEN** the two answers have each pixel of the image one time

#### Scenario: A large image
- **WHEN** the shape needs more than 64 parts at the finest level
- **THEN** the numbers come from a coarser level, and the answer names the size of its pixels

### Requirement: The separate objects of a channel

With `objects`, the read SHALL find the separate objects of one channel whose width is in the asked range, and it SHALL give the middle, the area, and the mean of each asked channel in the object and in a ring around it. The answer SHALL name its method with a version. It SHALL count the objects that are narrower and wider than the range apart.

#### Scenario: Each object with its middle and its area
- **WHEN** a channel has 48 round objects with a radius of 10 pixels on a ground with noise
- **THEN** the answer has 48 objects at their places, each with an area within 20 % of its own

#### Scenario: A stain on the skin
- **WHEN** a channel is bright only in a ring around some objects
- **THEN** the mean around these objects is high, and the mean in them is low

#### Scenario: Dark objects
- **WHEN** the objects are darker than the ground, and the client asks for dark ones
- **THEN** the answer has them

#### Scenario: Another width
- **WHEN** each object is narrower than the asked range
- **THEN** the list is empty, and `smaller` has their count

#### Scenario: A crowd
- **WHEN** the objects touch on each side, and the light between them stays far above the ground
- **THEN** the count is within 5 % of theirs

### Requirement: No object from noise

A place without an object SHALL give none, also when its noise is high, its light is not even, or a bright field ends in it.

#### Scenario: A ground with no object
- **WHEN** the shape has only noise and a slow change of the light
- **THEN** the answer has no object, at each asked width

### Requirement: The parts of the numbers of an image

A read SHALL answer for one part of the shape, and the answer SHALL name the count of the parts. The counts and the sums of all parts SHALL add up. An object SHALL be in one part only.

#### Scenario: An object at a border
- **WHEN** the middle of an object is on the border of four parts
- **THEN** one part has it

### Requirement: An image with no numbers

An image with red, green, and blue in each pixel, and objects with a typical width below 6 pixels of the full image, SHALL give `unsupported`. A shape outside of the image and a part after the last one SHALL give `bad_request`.

#### Scenario: Stained tissue
- **WHEN** a client asks for the numbers of an image with red, green, and blue in 8 or 16 bits
- **THEN** the answer is `unsupported`
