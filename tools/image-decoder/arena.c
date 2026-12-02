// The instance is discarded after one image. Its imported memory has a hard
// maximum, and the module has no imports for the host filesystem or OS.
#include <stddef.h>
#include <stdint.h>

extern uint8_t __heap_base;
static size_t top;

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
  // Allocations are never reused; WebAssembly provides zeroed memory.
  return malloc(count * size);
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
