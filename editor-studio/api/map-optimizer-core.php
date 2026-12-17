<?php
/** Shared DDNet optimizer limits and errors. No filesystem or PNG dependencies. */
declare(strict_types=1);

const MAP_OPTIMIZER_MAX_BYTES = 50331648; // 48 MiB, shared with map-edit and map-theme
const MAP_OPTIMIZER_MAX_UNCOMPRESSED = 536870912; // 512 MiB
const MAP_OPTIMIZER_MAX_IMAGES = 512;

class MapOptimizerException extends RuntimeException
{
    public string $codeName;
    public int $httpStatus;

    public function __construct(string $code, string $message, int $status = 400)
    {
        parent::__construct($message);
        $this->codeName = $code;
        $this->httpStatus = $status;
    }
}

function map_optimizer_fail(string $code, string $message, int $status = 400): never
{
    throw new MapOptimizerException($code, $message, $status);
}
