# Read shell lifecycle state without starting the Codex Node runtime during menu polling.
use strict;
use warnings;
use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW O_NONBLOCK S_ISREG);
use JSON::PP;

my ($file, $mode, $field) = @ARGV;
die "Invalid state path\n" unless defined $file && $file =~ m{^/};
# Apple's /tmp and /var are fixed system aliases; descend beneath their physical roots.
$file =~ s{^/(tmp|var)/}{/private/$1/} if $^O eq 'darwin';
my @parts = split m{/}, substr($file, 1), -1;
die "Invalid state path\n" if grep { $_ eq '' || $_ eq '.' || $_ eq '..' } @parts;
my $name = pop @parts;
chdir('/') or die "Cannot open state root\n";
for my $dir (@parts) {
    sysopen(my $parent, $dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        or die "Cannot open state ancestor\n";
    chdir($parent) or die "Cannot enter state ancestor\n";
}
sysopen(my $handle, $name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    or die "Cannot open state file\n";
my @info = stat($handle);
my $limit = $mode eq 'theme' ? 1_048_576 : 65_536;
die "Invalid state file\n" unless @info && S_ISREG($info[2]) && $info[3] == 1 &&
    $info[7] > 0 && $info[7] <= $limit;
my $bytes = '';
while (length($bytes) <= $limit) {
    my $count = sysread($handle, $bytes, $limit + 1 - length($bytes), length($bytes));
    die "Cannot read state file\n" unless defined $count;
    last if $count == 0;
}
die "State file changed during read\n" unless length($bytes) == $info[7] && length($bytes) <= $limit;

if ($mode eq 'text') {
    print $bytes;
    exit 0;
}
my $json = JSON::PP->new->utf8->allow_nonref;
my $state = eval { $json->decode($bytes) };
die "Invalid state JSON\n" unless ref($state) eq 'HASH' && keys %$state;
if ($mode eq 'theme') {
    # A simplified theme may occupy 1 MiB. Only its display fields enter the shell.
    my %display = map { $_ => $state->{$_} }
        grep { defined $state->{$_} && !ref($state->{$_}) } qw(id name);
    print $json->pretty->encode(\%display);
    exit 0;
}
# All historical state versions contain flat scalar fields. Match whole JSON tokens
# to detect duplicate names, including escaped spellings, before JSON::PP folds them.
my %seen;
while ($bytes =~ /("(?:[^"\\]|\\.)*")\s*(:?)/g) {
    next unless $2 eq ':';
    my $key = $json->decode($1);
    die "Duplicate state field\n" if $seen{$key}++;
}
my %numbers = (schemaVersion => [1, 4], port => [1024, 65535],
    injectorPid => [0, 2147483647], codexPid => [0, 2147483647], injectorProtocol => [1, 3]);
my %strings = map { $_ => 1 } qw(platform skinVersion injectorStartedAt injectorPath nodePath
    nodeVersion codexBundle codexExe codexVersion codexTeamId projectRoot themeDir session
    injectorMode createdAt appliedThemeId appliedThemeName verifiedAt updatedAt pausedAt themeId browserId);
for my $key (keys %$state) {
    my $value = $state->{$key};
    die "Invalid state field\n" unless defined $value && !ref($value);
    my $encoded = $json->encode($value);
    if (exists $numbers{$key}) {
        my ($min, $max) = @{$numbers{$key}};
        die "Invalid numeric state field\n" unless $encoded =~ /^\d+$/ && $value >= $min && $value <= $max;
    } else {
        die "Invalid text state field\n" unless $strings{$key} && $encoded =~ /^"/ && $value !~ /[\x00-\x1f\x7f]/;
    }
}
die "Invalid state platform\n" if exists $state->{platform} && $state->{platform} !~ /^darwin-(?:arm64|x86_64)$/;
die "Invalid state session\n" if exists $state->{session} && $state->{session} !~ /^(?:applying|active|paused|stale|off)$/;
if ($mode eq 'state') { print $json->pretty->encode($state); }
elsif ($mode eq 'field' && defined $field) {
    binmode STDOUT, ':encoding(UTF-8)';
    print $state->{$field} if exists $state->{$field};
} else { die "Invalid state read mode\n"; }
