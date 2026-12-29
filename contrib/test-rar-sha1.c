/*
 * Prints the SHA-1 and the name of every file in a RAR archive, for
 * test-rar-report.ts. If a file can't be unpacked, "error" and the reason
 * take the place of its SHA-1:
 *
 *   <sha1>\t<name>
 *   error <reason>\t<name>
 *
 * An error that ends the archive is "fatal <reason>\t". All names are UTF-8.
 *
 * usage: test-rar-sha1 VOLUME...
 */
#include <archive.h>
#include <archive_entry.h>

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

struct sha1 {
	uint32_t h[5];
	uint64_t size;
	unsigned char block[64];
};

static uint32_t
rol(uint32_t v, int n)
{
	return (v << n) | (v >> (32 - n));
}

static void
sha1_block(struct sha1 *s, const unsigned char *p)
{
	uint32_t w[80], a, b, c, d, e;
	int i;

	for (i = 0; i < 16; i++)
		w[i] = (uint32_t)p[i * 4] << 24 | (uint32_t)p[i * 4 + 1] << 16 |
		    (uint32_t)p[i * 4 + 2] << 8 | p[i * 4 + 3];
	for (; i < 80; i++)
		w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
	a = s->h[0];
	b = s->h[1];
	c = s->h[2];
	d = s->h[3];
	e = s->h[4];
	for (i = 0; i < 80; i++) {
		uint32_t f, k, t;

		if (i < 20) {
			f = (b & c) | (~b & d);
			k = 0x5a827999;
		} else if (i < 40) {
			f = b ^ c ^ d;
			k = 0x6ed9eba1;
		} else if (i < 60) {
			f = (b & c) | (b & d) | (c & d);
			k = 0x8f1bbcdc;
		} else {
			f = b ^ c ^ d;
			k = 0xca62c1d6;
		}
		t = rol(a, 5) + f + e + k + w[i];
		e = d;
		d = c;
		c = rol(b, 30);
		b = a;
		a = t;
	}
	s->h[0] += a;
	s->h[1] += b;
	s->h[2] += c;
	s->h[3] += d;
	s->h[4] += e;
}

static void
sha1_init(struct sha1 *s)
{
	static const uint32_t h[5] = { 0x67452301, 0xefcdab89, 0x98badcfe,
	    0x10325476, 0xc3d2e1f0 };

	memcpy(s->h, h, sizeof(h));
	s->size = 0;
}

static void
sha1_update(struct sha1 *s, const unsigned char *p, size_t n)
{
	size_t used = (size_t)(s->size & 63);

	s->size += n;
	if (used > 0) {
		size_t part = 64 - used < n ? 64 - used : n;

		memcpy(s->block + used, p, part);
		p += part;
		n -= part;
		if (used + part < 64)
			return;
		sha1_block(s, s->block);
	}
	for (; n >= 64; p += 64, n -= 64)
		sha1_block(s, p);
	if (n > 0)
		memcpy(s->block, p, n);
}

static void
sha1_print(struct sha1 *s)
{
	unsigned char end[72] = { 0x80 };
	uint64_t bits = s->size * 8;
	size_t pad = 64 - (size_t)((s->size + 8) & 63);
	int i;

	for (i = 0; i < 8; i++)
		end[pad + i] = (unsigned char)(bits >> (56 - 8 * i));
	sha1_update(s, end, pad + 8);
	for (i = 0; i < 5; i++)
		printf("%08x", (unsigned)s->h[i]);
}

static const char *
reason(struct archive *a)
{
	const char *s = archive_error_string(a);

	return s != NULL ? s : "no reason given";
}

/* Zeros for what the archive leaves out between two blocks. */
static void
sha1_zeros(struct sha1 *s, int64_t n)
{
	static const unsigned char zeros[4096];

	while (n > 0) {
		size_t part = n < (int64_t)sizeof(zeros) ? (size_t)n :
		    sizeof(zeros);

		sha1_update(s, zeros, part);
		n -= part;
	}
}

#ifdef _WIN32
#define OPEN_VOLUMES	archive_read_open_filenames_w
int
wmain(int argc, wchar_t **argv)
#else
#define OPEN_VOLUMES	archive_read_open_filenames
int
main(int argc, char **argv)
#endif
{
	struct archive *a = archive_read_new();
	struct archive_entry *entry;
	int r;

#ifdef _WIN32
	_setmode(_fileno(stdout), _O_BINARY);
#endif
	if (argc < 2) {
		fprintf(stderr, "usage: test-rar-sha1 VOLUME...\n");
		return 2;
	}
	archive_read_support_format_rar(a);
	archive_read_support_format_rar5(a);
	/* The list of names ends with the NULL of argv. */
	r = OPEN_VOLUMES(a, (void *)(argv + 1), 256 * 1024);
	while (r == ARCHIVE_OK || r == ARCHIVE_WARN) {
		const char *name;
		const void *buff;
		size_t size;
		int64_t offset, end = 0;
		struct sha1 s;

		do
			r = archive_read_next_header(a, &entry);
		while (r == ARCHIVE_RETRY);
		if (r != ARCHIVE_OK && r != ARCHIVE_WARN)
			break;
		if (archive_entry_filetype(entry) == AE_IFDIR)
			continue;
		name = archive_entry_pathname_utf8(entry);
		if (name == NULL)
			name = "?";
		sha1_init(&s);
		while ((r = archive_read_data_block(a, &buff, &size, &offset)) ==
		    ARCHIVE_OK || r == ARCHIVE_WARN) {
			if (size == 0)
				continue;
			if (offset < end) {
				r = ARCHIVE_FAILED;
				archive_set_error(a, -1, "overlapping blocks");
				break;
			}
			sha1_zeros(&s, offset - end);
			sha1_update(&s, buff, size);
			end = offset + size;
		}
		if (r == ARCHIVE_EOF) {
			sha1_print(&s);
			printf("\t%s\n", name);
		} else
			printf("error %s\t%s\n", reason(a), name);
		if (r != ARCHIVE_FATAL)
			r = ARCHIVE_OK;
	}
	if (r != ARCHIVE_EOF)
		printf("fatal %s\t\n", reason(a));
	archive_read_free(a);
	return r == ARCHIVE_EOF ? 0 : 1;
}
