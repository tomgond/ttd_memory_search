#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static const uint8_t gPattern[8] = {0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88};

// Region allocated at startup and later modified via VirtualProtect.
__declspec(align(16)) static uint8_t gStaticSlot[64];

static void wait_for_enter(const char *message)
{
    printf("\n[pause] %s\n    Press Enter to continue...", message);
    fflush(stdout);

    int ch;
    while ((ch = getchar()) != '\n' && ch != EOF)
    {
        /* Consume until newline (handles CRLF and extra characters). */
    }
    printf("\n");
}

static void write_pattern_to_static_region(void)
{
    DWORD old_protect = 0;
    if (!VirtualProtect(gStaticSlot, sizeof(gStaticSlot), PAGE_READWRITE, &old_protect))
    {
        fprintf(stderr, "[!] VirtualProtect on static region failed (%lu)\n", GetLastError());
        return;
    }

    memcpy(gStaticSlot + 8, gPattern, sizeof(gPattern));

    DWORD tmp = 0;
    if (!VirtualProtect(gStaticSlot, sizeof(gStaticSlot), old_protect, &tmp))
    {
        fprintf(stderr, "[!] VirtualProtect restore failed (%lu)\n", GetLastError());
    }

    printf("[+] Pattern written to static region at %p\n", (void *)(gStaticSlot + 8));
}

static uint8_t *write_pattern_to_allocated_region(void)
{
    SIZE_T size = 0x1000;
    uint8_t *buffer = (uint8_t *)VirtualAlloc(NULL, size, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
    if (!buffer)
    {
        fprintf(stderr, "[!] VirtualAlloc failed (%lu)\n", GetLastError());
        return NULL;
    }

    memcpy(buffer + 0x200, gPattern, sizeof(gPattern));
    printf("[+] Pattern written to allocated region at %p\n", (void *)(buffer + 0x200));
    return buffer;
}

static bool protection_allows_read(DWORD protect)
{
    if (protect & PAGE_GUARD)
    {
        return false;
    }
    switch (protect & 0xff)
    {
    case PAGE_READONLY:
    case PAGE_READWRITE:
    case PAGE_WRITECOPY:
    case PAGE_EXECUTE_READ:
    case PAGE_EXECUTE_READWRITE:
    case PAGE_EXECUTE_WRITECOPY:
        return true;
    default:
        return false;
    }
}

static size_t scan_current_process(const uint8_t *pattern, size_t pattern_len)
{
    SYSTEM_INFO si;
    GetSystemInfo(&si);

    MEMORY_BASIC_INFORMATION mbi;
    uint8_t *addr = (uint8_t *)si.lpMinimumApplicationAddress;
    const uint8_t *max_addr = (const uint8_t *)si.lpMaximumApplicationAddress;

    size_t hits = 0;

    while (addr < max_addr)
    {
        SIZE_T queried = VirtualQuery(addr, &mbi, sizeof(mbi));
        if (queried == 0)
        {
            addr += 0x1000;
            continue;
        }

        if (mbi.State == MEM_COMMIT && protection_allows_read(mbi.Protect))
        {
            uint8_t *region = (uint8_t *)mbi.BaseAddress;
            SIZE_T region_size = mbi.RegionSize;
            SIZE_T i;

            for (i = 0; i + pattern_len <= region_size; ++i)
            {
                if (memcmp(region + i, pattern, pattern_len) == 0)
                {
                    printf("[*] Found pattern at %p (protect=0x%lx, state=0x%lx)\n",
                           (void *)(region + i), (unsigned long)mbi.Protect, (unsigned long)mbi.State);
                    ++hits;
                }
            }
        }

        addr += mbi.RegionSize;
    }

    return hits;
}

int main(void)
{
    DWORD pid = GetCurrentProcessId();
    printf("ttd_memscan demo pattern: ");
    for (size_t i = 0; i < sizeof(gPattern); ++i)
    {
        printf("%02x", gPattern[i]);
    }
    printf("\n");
    printf("[i] Demo process PID: %lu\n", (unsigned long)pid);

    wait_for_enter("Stage 1: attach WinDbg / start TTD before runtime allocations.");

    write_pattern_to_allocated_region();

    wait_for_enter("Stage 2: runtime allocation is populated; inspect it before patching static memory.");

    write_pattern_to_static_region();

    wait_for_enter("Press enter to exit. Close TTD recording before closing this window.");
}
