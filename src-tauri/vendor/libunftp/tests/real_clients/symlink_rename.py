"""Rename symbolic links with ftplib: the link moves, its target stays, and
neither name may lead outside the root.

The harness creates `link_to_file` (to `hello.txt`), the dangling link
`dangling` and `up` (to the root's parent, which contains `outside.txt`).
"""
import ftplib
import sys


def expect_rejected(ftp, command):
    try:
        ftp.sendcmd(command)
    except ftplib.error_perm as error:
        assert str(error).startswith('550 '), error
    else:
        raise AssertionError(f'{command} must be rejected')


with ftplib.FTP() as ftp:
    ftp.connect('127.0.0.1', int(sys.argv[1]), timeout=10)
    ftp.login()
    assert ftp.rename('link_to_file', 'renamed_file').startswith('250 ')
    # Renaming the entry must not need its target.
    assert ftp.rename('dangling', 'renamed_dangling').startswith('250 ')
    names = set(ftp.nlst())
    assert {'renamed_file', 'renamed_dangling'} <= names, names
    assert not {'link_to_file', 'dangling'} & names, names
    assert ftp.size('renamed_file') == 11
    expect_rejected(ftp, 'RNFR up/outside.txt')
    assert ftp.sendcmd('RNFR renamed_file').startswith('350 ')
    expect_rejected(ftp, 'RNTO up/moved')
    assert ftp.sendcmd('NOOP').startswith('200 ')
