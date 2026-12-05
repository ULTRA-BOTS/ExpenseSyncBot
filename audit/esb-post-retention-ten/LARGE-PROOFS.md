# Large proof artifacts

Oversized JSON proof documents are stored as lossless standard gzip files. The artifact manifest records both compressed and exact uncompressed hashes and byte counts. A standard gzip reader restores the JSON without any custom codec.
