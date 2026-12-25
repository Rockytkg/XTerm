"""A valid TLS login must not bypass configured control/data encryption policy."""
import ftplib
import ssl
import sys

with ftplib.FTP_TLS(context=ssl._create_unverified_context()) as ftp:
    ftp.connect('127.0.0.1', int(sys.argv[1]), timeout=10)
    ftp.login('test', 'test')
    for command in ('CCC', 'PASV'):
        if command == 'PASV':
            ftp.prot_c()  # Policy is enforced when opening/using the data channel.
        try:
            ftp.sendcmd(command)
        except ftplib.error_perm as error:
            assert str(error).startswith('534'), error
        else:
            raise AssertionError(command + ' bypassed FTPS policy')
