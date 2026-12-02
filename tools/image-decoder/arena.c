// The instance is discarded after one image. Its imported memory has a hard
// maximum, and the module has no imports for the host filesystem or OS.
#include <stddef.h>
#include <stdint.h>
#include <string.h>

extern uint8_t __heap_base;
static size_t top;

void reset_arena(void) {
  top = 0;
}

void* malloc(size_t bytes) {
  size_t start = top ? top : (size_t)&__heap_base;
  if (bytes > SIZE_MAX - start - 15) return NULL;
  size_t end = (start + bytes + 15) & ~(size_t)15;
  size_t pages = __builtin_wasm_memory_size(0);
  size_t needed = (end >> 16) + !!(end & 65535);
  if (pages < needed && __builtin_wasm_memory_grow(0, needed - pages) == SIZE_MAX) return NULL;
  top = end;
  return (void*)start;
}

void* calloc(size_t count, size_t size) {
  if (size && count > SIZE_MAX / size) return NULL;
  size_t bytes = count * size;
  void* allocation = malloc(bytes);
  if (allocation) memset(allocation, 0, bytes);
  return allocation;
}

void free(void* allocation) {
  (void)allocation;
}

int memcmp(const void* left, const void* right, size_t size) {
  const uint8_t* a = left;
  const uint8_t* b = right;
  for (size_t i = 0; i < size; i++) {
    if (a[i] != b[i]) return (int)a[i] - (int)b[i];
  }
  return 0;
}
