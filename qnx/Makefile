# Builds the QNX programs for 64-bit ARM (aarch64, little-endian).
# Run inside the QNX SDP container after: source /root/qnx800/qnxsdp-env.sh
# (From the Mac, just run ./build.sh, which does all of that for you.)

CC     = qcc
CFLAGS = -Vgcc_ntoaarch64le -O2 -Wall -Wextra -Werror
BUILD  = build

PROGS  = actuator controller sensor watchdog fault_agent hello_ipc

# Extra libraries per program: sockets live in libsocket on QNX.
LIBS_fault_agent = -lsocket
LIBS_watchdog    = -Wl,-Bstatic -lham -Wl,-Bdynamic   # QNX HAM client library

all: $(addprefix $(BUILD)/,$(PROGS))

$(BUILD)/%: %.c faultlab.h | $(BUILD)
	$(CC) $(CFLAGS) -o $@ $< $(LIBS_$*)

$(BUILD):
	mkdir -p $(BUILD)

clean:
	rm -rf $(BUILD)

.PHONY: all clean
