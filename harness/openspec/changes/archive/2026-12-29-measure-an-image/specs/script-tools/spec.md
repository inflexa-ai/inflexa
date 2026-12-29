## ADDED Requirements

### Requirement: A script measures an image through measure_image

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_image`. Without it, the agent MUST have no such tool. The tool MUST take the image, the plane, the time, and the region of an open view. The tool and `measure_rows` together MUST obey the limit of two reads at the same time. When a part fails, the call MUST fail, and it MUST NOT give the sum of the others.

#### Scenario: The facts of an image
- **WHEN** a script asks with only a path
- **THEN** the answer has the images, the channels, and the size of a pixel, and no other read runs

#### Scenario: The brightness of a region
- **GIVEN** an answer with two parts
- **WHEN** a script asks for a channel in the region of a view
- **THEN** the mean, the smallest, and the largest number are the ones of both parts
- **AND** the call record names the read by its path with the hash `version:` and the version of the file

#### Scenario: A region that is too large
- **WHEN** the first answer names more than 64 parts
- **THEN** the call fails after this one part, and the error asks for a smaller region

#### Scenario: Too many objects
- **WHEN** the objects of the parts have more than 1,000,000 numbers together
- **THEN** the call fails with no read of the parts that wait, and the error asks for a smaller region

### Requirement: An answer about an image names its choices

The answer of `measure_image` MUST name the file, its version, the image, and the method with its version. A share of positive objects MUST come with its limit, with who set the limit, and with the range of the share between a limit 20 % lower and one 20 % higher. When no object is found, the estimated count MUST be null and never 0, and the answer MUST say why. The share MUST be a text with its range, thus an agent cannot take the share without the range.

Each number of the brightness MUST have its statistic in its name. The text of the median of a channel MUST also hold the count of the objects above a limit of the tool, because a median of 0 does not show a stain in fewer than half of the objects. The channel of the objects and a channel with no name MUST have no such count.

A channel with no name in the file MUST have the name null. A search for objects or a share on such a channel MUST fail until the call gives its stain, and the error MUST tell the agent to ask the person.

#### Scenario: The share of positive cells
- **WHEN** a script asks which share of the objects is above 100 around them
- **THEN** the answer has this share, the limit 100 from the caller, and the range between the shares for 120 and 80

#### Scenario: A limit of the tool
- **WHEN** a script gives no limit
- **THEN** the tool takes one, and the answer says that it is from the tool

#### Scenario: A stain in some of the objects
- **GIVEN** 95 objects, and 22 of them are bright in a channel that is 0 in the others
- **WHEN** a script asks for the objects and this channel
- **THEN** the median is 0, and the same text says that 22 of 95 objects are above the limit

#### Scenario: Nothing is found
- **WHEN** the reader finds no object in the range, and 40 narrower ones
- **THEN** the count is null, and the answer says that 40 are narrower

#### Scenario: A channel with no name
- **WHEN** the file has no name for its third channel, and a script asks for the objects in it
- **THEN** the call fails before a measure, and the error says to ask the person
- **AND** the same call with the stain that the person gave has the objects

#### Scenario: Objects that are all the same
- **WHEN** a script gives no limit, and each object has the same number
- **THEN** there is no share, and the answer says why

#### Scenario: No size of a pixel
- **WHEN** the file gives no size of a pixel, and the script gives a width in micrometers
- **THEN** the call fails, and the error asks for the size or for a width in pixels

#### Scenario: Stained tissue
- **WHEN** the image has colors
- **THEN** the call fails before a measure, and the error says why
