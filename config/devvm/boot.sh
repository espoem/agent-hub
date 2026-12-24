#!/bin/sh
# Runs at every boot of the VM.
set -e
# Linux keeps new files in memory for up to half a minute, and a killed VM would lose them. Now it takes about 2 s.
sysctl -qw vm.dirty_writeback_centisecs=50 vm.dirty_expire_centisecs=50
mount -o remount,commit=1 /home
# Compressed memory lets a job outgrow a small VM. The host never gets back what a VM once used.
modprobe zram
echo zstd >/sys/block/zram0/comp_algorithm
grep MemTotal /proc/meminfo | tr -dc 0-9 | sed 's/$/K/' >/sys/block/zram0/disksize
mkswap /dev/zram0
swapon /dev/zram0
# A VM without memory could swap for minutes and answer nobody. Now the kernel ends the largest process as soon as
# memory in use would leave within 100 ms. With 1000 ms it also ended jobs that fit into the compressed memory.
echo 100 >/sys/kernel/mm/lru_gen/min_ttl_ms
