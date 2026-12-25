"""Check that transfers and metadata agree on the target of a filesystem symlink."""
import ftplib
import io
import sys

with ftplib.FTP() as ftp:
    ftp.connect('127.0.0.1', int(sys.argv[1]), timeout=10)
    ftp.login()
    reply = ftp.sendcmd('MDTM alias')
    assert reply == '213 20200101000000', reply

    # The link stores "payload" (7 bytes), but the file has 11 bytes.
    # Using the link's own size for APPE would truncate the original prefix.
    reply = ftp.storbinary('APPE alias', io.BytesIO(b'!'))
    assert reply.startswith('226 '), reply
    for name in ('alias', 'payload'):
        data = bytearray()
        reply = ftp.retrbinary(f'RETR {name}', data.extend)
        assert reply.startswith('226 '), reply
        assert data == b'hello world!', (name, data)
    reply = ftp.sendcmd('SIZE alias')
    assert reply == '213 12', reply

    for name in ('dangling', 'escaping'):
        for verb in ('SIZE', 'MDTM'):
            command = f'{verb} {name}'
            try:
                ftp.sendcmd(command)
            except ftplib.error_perm as error:
                assert str(error).startswith('550 '), (command, error)
            else:
                raise AssertionError(f'{command} accepted an unavailable target')
    ftp.quit()
