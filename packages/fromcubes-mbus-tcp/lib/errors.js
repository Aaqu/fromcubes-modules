"use strict";

/**
 * Every failure this package reports. A flow branches on `code`; the message is
 * for people.
 *
 * Per device (in a result's `error`):
 *   NO_RESPONSE      nothing answered within the response timeout, retries included
 *   INVALID_FRAME    bytes arrived, but no valid frame (noise, several meters at once)
 *   COLLISION        a wildcard secondary address matched more than one meter
 *   DEVICE_ERROR     the meter answered with an application error
 *   DECODE_ERROR     a valid frame whose content this package cannot read
 *   CONNECTION_LOST  the gateway dropped the TCP connection, twice during one read
 *   NOT_CONNECTED    there was no connection to the gateway
 *
 * For the whole message (Catch node):
 *   NOT_CONNECTED, BUSY, INVALID_ADDRESS, CLOSED
 */
class MbusError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MbusError";
    this.code = code;
  }
}

module.exports = { MbusError };
